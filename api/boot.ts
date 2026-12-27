import { Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import type { HttpBindings } from "@hono/node-server";
import { fetchRequestHandler } from "@trpc/server/adapters/fetch";
import { appRouter } from "./router";
import { cookieOf, createContext } from "./context";
import { clientAddress, socketAddress } from "./lib/request";
import { env } from "./lib/env";
import { startMqttService, getMqttStatus } from "./mqtt/service";
import { startPollerService } from "./poller/service";
import { startMessageLoop } from "./alarms/deliver";
import { startOfflineLoop } from "./alarms/offline";
import { startAlarmSweep } from "./alarms/sweep";
import { databaseAnswers, metricsText, httpRequestDone, startWatchdogLoop } from "./lib/observability";
import { deviceNetworks } from "./lib/device-host";
import { standDown } from "./lib/leader";
import { loopStates, startLoop } from "./lib/loops";
import { captureError, installErrorHandlers } from "./lib/error-reporting";
import crypto from "node:crypto";

// Audit wave 4: report unhandledRejection/uncaughtException (Sentry when
// SENTRY_DSN is set, process log otherwise). Installed FIRST so every later
// boot failure is captured. uncaughtException exits after a ~1s flush — a
// process in an unknown state must stop, not keep commanding plant.
installErrorHandlers();

// Audit P1-2: AUTH_REQUIRED=false flips the system to open demo mode — RBAC
// bypassed, cross-org access, no audit trail. That must never run in
// production, so refuse to boot instead of starting silently unauthenticated.
// Dev behavior is unchanged.
if (env.isProduction && process.env.AUTH_REQUIRED === "false") {
  throw new Error(
    "FATAL: AUTH_REQUIRED=false is forbidden when NODE_ENV=production " +
      "(open demo mode disables auth, RBAC and audit logging). " +
      "Unset AUTH_REQUIRED or set it to true.",
  );
}

deviceNetworks(); // a setting that is wrong has to be seen now

// audit P1-1: VITE_API_TOKEN is deprecated (a build-time shared static token
// baked into the frontend bundle is not a credential). Behavior is unchanged
// for now — this is a non-breaking deprecation warning only.
if (process.env.VITE_API_TOKEN) {
  console.warn(
    "[deprecation] VITE_API_TOKEN is deprecated and will be removed in v11 — " +
      "use session login (et_session cookie) instead of a shared static token.",
  );
}

// ─── Background work ─────────────────────────────────────────────────────────
// Each loop starts on its own (api/lib/loops.ts) and none of them can take the
// HTTP API down. MQTT: the app is always a broker CLIENT — of the broker at
// MQTT_URL when set (HA mode), else of the local dev broker on 127.0.0.1:1883.
await startLoop("mqtt", startMqttService);
// Direct-connected inverters / BESS. No-op when no device has a host/port.
await startLoop("poller", startPollerService);
await startLoop("offline-devices", startOfflineLoop);
await startLoop("alarm-sweep", startAlarmSweep);
await startLoop("lost-commands", async () => (await import("./control/execute")).startLostCommandLoop());
// v7/C5: retention + downsampling (MySQL store only — TimescaleDB uses native
// continuous aggregates + retention policies).
if ((process.env.TELEMETRY_STORE || (process.env.TIMESCALE_URL ? "timescale" : "mysql")) !== "timescale") {
  await startLoop("retention", async () => (await import("./telemetry/rollup")).startRetentionLoop());
}
await startLoop("watchdog", startWatchdogLoop); // v7/C9
// Messages to people and events for other systems: every replica works on both
// queues, and claims what it sends (api/lib/outbox.ts).
await startLoop("alarm-messages", startMessageLoop);
await startLoop("webhooks", async () => (await import("./webhooks/dispatch")).startWebhookLoop());
// The loops below hold a database lease each (api/lib/leader.ts), so exactly
// one replica acts: two EMS controllers would fight over a setpoint, two
// export builders would publish a truncated archive.
await startLoop("ems", async () => (await import("./ems/controller")).startEmsLoop()); // v8/D1
await startLoop("reports", async () => (await import("./reports/scheduler")).startReportLoop()); // v8/D3
await startLoop("ota", async () => (await import("./ota/manager")).startOtaLoop()); // v8/D5
await startLoop("exports", async () => (await import("./orgs/export")).startExportLoop()); // §9.14
await startLoop("org-deletion", async () => (await import("./orgs/purge")).startDeletionLoop()); // §9.14
await startLoop("battery-health", async () => (await import("./ems/soh-tracker")).startSohLoop()); // §9.5
await startLoop("optimizer", async () => (await import("./ems/optimizer")).startOptimizerLoop()); // §9.3

const app = new Hono<{ Bindings: HttpBindings }>();

// tRPC payloads are small JSON — 50 MB was a DoS surface (v4 F-09).
app.use(bodyLimit({ maxSize: 2 * 1024 * 1024 }));

// v7/C9: request-id + access log for every API call (slow/error requests are
// warned; all requests feed the /metrics http counters).
app.use("/api/*", async (c, next) => {
  const reqId = crypto.randomUUID().slice(0, 8);
  const start = Date.now();
  await next();
  const ms = Date.now() - start;
  c.header("x-request-id", reqId);
  httpRequestDone(c.req.method, c.req.path, c.res.status, ms, reqId);
});

// Constant-time header comparison. A plain `!==` leaks the shared secret one
// byte at a time through response timing, so hash both sides to a fixed length
// first (timingSafeEqual throws on a length mismatch) and compare the digests.
function timingSafeMatches(received: string | undefined, expected: string): boolean {
  if (received === undefined) return false;
  const a = crypto.createHash("sha256").update(received).digest();
  const b = crypto.createHash("sha256").update(expected).digest();
  return crypto.timingSafeEqual(a, b);
}

// v7/C9: Prometheus scrape endpoint. Unauthenticated unless METRICS_TOKEN is
// set; deploy/nginx.conf does not expose it, so scrape the replicas directly.
app.get("/metrics", async (c) => {
  const token = process.env.METRICS_TOKEN;
  if (token && !timingSafeMatches(c.req.header("authorization"), `Bearer ${token}`)) {
    return c.text("Unauthorized\n", 401);
  }
  c.header("content-type", "text/plain; version=0.0.4; charset=utf-8");
  return c.body(await metricsText());
});

// v8/D6: liveness — process is up. Always 200, unauthenticated, dependency-free.
app.get("/healthz", (c) => c.json({ status: "ok" }));

// v8/D6: readiness — can this replica answer requests? That needs the database
// and nothing else. The broker is reported but does not decide: it is shared by
// every replica, so making it a condition took the whole web UI out of rotation
// at the moment operators needed it to see what was wrong. Lost ingestion has
// its own alarm (api/lib/observability.ts).
app.get("/readyz", async (c) => {
  const dbOk = await databaseAnswers();
  const mqtt = getMqttStatus();
  const broker = !mqtt.running || !mqtt.connected ? "disconnected" : mqtt.subscribed ? "ok" : "not subscribed";
  const body = {
    status: !dbOk ? "not ready" : broker === "ok" ? "ready" : "degraded",
    components: {
      db: dbOk ? "ok" : "error",
      broker,
      brokerMode: process.env.MQTT_URL ? "external" : "embedded-dev",
      loopsDown: loopStates().filter((l) => !l.started).map((l) => l.name),
    },
  };
  return c.json(body, dbOk ? 200 : 503);
});

// Optional bearer-token guard for real deployments (v4 F-01): when API_TOKEN is
// set, every API call must send `Authorization: Bearer <token>`. The frontend
// sends it from VITE_API_TOKEN (build time). Unset = open demo mode.
app.use("/api/trpc/*", async (c, next) => {
  const token = process.env.API_TOKEN;
  if (token && !timingSafeMatches(c.req.header("authorization"), `Bearer ${token}`)) {
    return c.json({ error: "Unauthorized" }, 401);
  }
  await next();
});

app.use("/api/trpc/*", async (c) => {
  return fetchRequestHandler({
    endpoint: "/api/trpc",
    req: c.req.raw,
    router: appRouter,
    createContext: (opts) => createContext(opts, socketAddress(c)),
    // More than a page of ours asks for at once (providers/trpc.tsx).
    maxBatchSize: 100,
    // The caller is told only that something went wrong (middleware.ts); what
    // it was belongs here.
    onError: ({ error, path }) => {
      // The driver's own words rather than the query builder's, which repeat
      // every value that was in the query.
      if (error.code === "INTERNAL_SERVER_ERROR") captureError(error.cause?.cause ?? error.cause ?? error, { procedure: path });
    },
  });
});

// v7/C11: public REST API (Bearer API-key auth — see api/rest/v1.ts).
const { restV1 } = await import("./rest/v1");
app.route("/api/v1", restV1);

// §9.12: OIDC single sign-on. Plain HTTP routes rather than tRPC, because the
// browser is REDIRECTED through them by the identity provider — a tRPC
// procedure cannot be a redirect target.
//
// Disabled unless a provider row says otherwise, and password login is never
// removed: this is the one §9 item that cannot be proved end to end in CI
// (there is no identity provider on a runner), so it ships behind a flag with
// the parts that decide trust covered by unit tests instead.
const SSO_COOKIE = "et_sso";

app.get("/api/auth/oidc/:providerId/start", async (c) => {
  const { startLogin } = await import("./auth/oidc-flow");
  const id = Number(c.req.param("providerId"));
  if (!Number.isInteger(id)) return c.json({ error: "invalid provider" }, 400);
  try {
    // From the origin the BROWSER sees, not c.req.url: behind the TLS proxy
    // the app is spoken to over plain HTTP, and an identity provider compares
    // redirect_uri exactly against the https:// one registered with it.
    const { isSecureReq, publicOrigin } = await import("./lib/auth");
    const redirectUri = `${publicOrigin(c.req.raw)}/api/auth/oidc/callback`;
    const { url, state } = await startLogin(id, redirectUri, c.req.query("redirectTo") ?? null);
    // Whoever comes back must be who left. Otherwise somebody could begin a
    // sign-in with their own account, send the last link of it to a colleague,
    // and have them work — and type — in an account that is not theirs.
    const secure = isSecureReq(c.req.raw) ? "; Secure" : "";
    c.header("set-cookie", `${SSO_COOKIE}=${state}; Path=/api/auth/oidc; HttpOnly; SameSite=Lax; Max-Age=600${secure}`);
    return c.redirect(url, 302);
  } catch (e) {
    console.warn("[oidc] start failed:", e instanceof Error ? e.message : e);
    return c.json({ error: e instanceof Error ? e.message : "single sign-on is unavailable" }, 400);
  }
});

app.get("/api/auth/oidc/callback", async (c) => {
  const { completeLogin, safeRedirect } = await import("./auth/oidc-flow");
  const state = c.req.query("state") ?? "";
  const code = c.req.query("code") ?? "";
  // The IdP reports its own failures here. Surfacing its message verbatim
  // would reflect attacker-controlled text onto our own origin.
  const idpError = c.req.query("error");
  if (idpError) {
    console.warn(`[oidc] provider returned error: ${idpError}`);
    return c.redirect("/?sso=failed", 302);
  }
  if (!state || !code) return c.redirect("/?sso=failed", 302);
  if (cookieOf(c.req.raw, SSO_COOKIE) !== state) {
    console.warn("[oidc] callback refused: this browser did not start that sign-in");
    return c.redirect("/?sso=failed", 302);
  }
  try {
    // The token exchange must send the SAME redirect_uri the authorization
    // request carried, so it is built by the same function.
    const { publicOrigin } = await import("./lib/auth");
    const redirectUri = `${publicOrigin(c.req.raw)}/api/auth/oidc/callback`;
    const from = { req: c.req.raw, ip: clientAddress(c.req.raw, socketAddress(c)) };
    const result = await completeLogin(from, state, code, redirectUri);
    for (const cookie of result.cookies) c.header("set-cookie", cookie, { append: true });
    return c.redirect(safeRedirect(result.redirectTo), 302);
  } catch (e) {
    // Logged in full, shown as a generic failure: the reasons a login was
    // refused ("no account exists for this address") are an account-existence
    // oracle on an unauthenticated endpoint.
    console.warn("[oidc] callback failed:", e instanceof Error ? e.message : e);
    return c.redirect("/?sso=failed", 302);
  }
});

// §9.14: export download. A plain HTTP route rather than a tRPC procedure
// because the archive is a file — tens of millions of rows for a year of
// interval data — and it is streamed rather than serialized into a response
// body. Authorization is the token itself: random, short-lived and re-issuable
// by anyone who could have asked for the export in the first place (see
// orgs.exportLink), which is why it does not need a session here.
app.get("/api/exports/:token", async (c) => {
  const { exportForToken } = await import("./orgs/export");
  const row = await exportForToken(c.req.param("token"));
  // One message for "wrong token", "expired token" and "archive already
  // cleaned up": distinguishing them would tell someone holding a stale link
  // which of those it is.
  if (!row?.filePath) return c.json({ error: "Not Found" }, 404);
  const fs = await import("node:fs");
  const { Readable } = await import("node:stream");
  const stat = fs.statSync(row.filePath);
  // Readable.toWeb rather than handing the Node stream straight to Response:
  // that only works because the server adapter happens to accept one, and an
  // export is not the place to depend on an adapter's tolerance.
  return new Response(Readable.toWeb(fs.createReadStream(row.filePath)) as unknown as ReadableStream, {
    headers: {
      "content-type": "application/x-ndjson",
      "content-length": String(stat.size),
      "content-disposition": `attachment; filename="org-${row.orgId}-export-${row.id}.ndjson"`,
      // An export is a copy of a tenant's entire history; nothing in between
      // should keep one.
      "cache-control": "no-store",
    },
  });
});

app.all("/api/*", (c) => c.json({ error: "Not Found" }, 404));

export default app;

if (env.isProduction) {
  const { serve } = await import("@hono/node-server");
  const { serveStaticFiles } = await import("./lib/vite");
  serveStaticFiles(app);

  const port = parseInt(process.env.PORT || "3000");
  // Wave 7: bind all interfaces explicitly (container preview reaches the app
  // from outside the container). HOST overrides for special deployments.
  const hostname = process.env.HOST || "0.0.0.0";
  const server = serve({ fetch: app.fetch, port, hostname }, () => {
    console.log(`Server running on http://${hostname}:${port}/`);
  });

  // Stop accepting new requests as soon as the orchestrator asks us to stop.
  // The telemetry write-ahead log already drains its queue on these signals
  // and then exits (api/telemetry/index.ts); closing the listener first means
  // in-flight requests finish while no new ones are admitted, instead of the
  // process exiting underneath a request that is still being served.
  // close() only stops the listener — established connections finish normally.
  const closeListener = (sig: string) => {
    console.log(`[http] ${sig} received — no longer accepting new connections`);
    server.close();
    void standDown();
  };
  process.once("SIGTERM", () => closeListener("SIGTERM"));
  process.once("SIGINT", () => closeListener("SIGINT"));
}
