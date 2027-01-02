// v7/C11: public REST API, Bearer API-key authenticated.
//
//   GET /api/v1/sites                all sites
//   GET /api/v1/devices              meters + gateway/site context
//                                    [?limit=&cursor=] opt-in keyset paging
//   GET /api/v1/devices/:id/latest   latest telemetry row for one device
//   GET /api/v1/devices/:id/energy   v8/D2: settlement energy intervals
//   GET /api/v1/devices/:id/telemetry audit wave 4/Task 4: multi-metric bucketed series
//   PUT /api/v1/devices/:id/ems-plan v9 Contract A: push an EMS plan (upsert)
//   GET /api/v1/devices/:id/ems-plan v9 Contract A: active/next EMS plan
//   GET /api/v1/tariffs              tariffs, for their ids
//   PUT /api/v1/tariffs/:id/prices   day-ahead prices for the built-in optimizer
//   GET /api/v1/alarms[?status=]     alarms (default: active)
//                                    [&limit=&cursor=] opt-in keyset paging
//   GET /api/v1/events               what has happened, the newest first
//                                    [?kinds=&device=&site=&from=&to=&limit=&cursor=]
//
//   GET /api/v1/openapi.json       §9.13: the machine-readable spec
//
// Auth: `Authorization: Bearer etk_...` with a non-revoked key. Keys are
// managed via the tRPC apiKeys router (admin) — see docs/api-v1.md.
//
// §9.13: every authenticated request is rate limited per (key, scope), and the
// response carries X-RateLimit-Limit / -Remaining / -Scope. Over the limit is
// a 429 with Retry-After.
import { Hono, type Context } from "hono";
import { and, desc, eq, gt, lt, or, sql } from "drizzle-orm";
import { getDb } from "../queries/connection";
import { parseJson } from "../queries/json";
import { alarms, deviceProfiles, gateways, meters, sites, tariffs } from "@db/schema";
import { visibleAlarms } from "../alarms/located";
import type { ControllableMap } from "../control/encode";
import { powerChannel } from "../ems/power";
import { importPrices, MAX_PRICES, type ImportedPrice } from "../ems/prices";
import { lookupApiKey } from "../lib/api-keys";
import { digest, recordAudit } from "../lib/audit";
import { clientAddress, socketAddress } from "../lib/request";
import { energyOf, newestOf, seriesOf } from "../telemetry/measured";
import { METRIC_KEY_RE } from "../telemetry/types";
import { consume } from "./rate-limit-store";
import { openApiSpec } from "./openapi";
import { scopesOf, type ApiScope } from "@contracts/api-scopes";
import { asDeviceType, ENERGY_FLOWS, PRIMARY_POWER_KEY } from "@contracts/devices";
import { EVENT_KINDS, eventText, type EventKind } from "@contracts/events";
import { modelName } from "@contracts/profiles";
import { asCursor, events } from "../events/list";

type Vars = {
  Variables: { apiKey: { id: number; name: string; orgId: number | null; scopes: string[] | null } };
};
export const restV1 = new Hono<Vars>();

// "read" covers whatever is read, "control" whatever is changed; some routes
// ask for a second scope on top (endpointScope below).
export function requiredScope(method: string): "read" | "control" {
  return method.toUpperCase() === "GET" ? "read" : "control";
}

// Endpoint-specific scope required IN ADDITION to the coarse method scope.
export function endpointScope(method: string, path: string): ApiScope | null {
  const m = method.toUpperCase();
  // Both decide what the batteries do.
  if (m === "PUT" && /\/(devices\/\d+\/ems-plan|tariffs\/\d+\/prices)\/?$/.test(path)) return "ems:write";
  if (m === "GET" && /\/devices\/\d+\/telemetry\/?$/.test(path)) return "telemetry:read";
  return null;
}

restV1.use("*", async (c, next) => {
  const header = c.req.header("authorization") ?? "";
  const raw = header.startsWith("Bearer ") ? header.slice(7).trim() : "";
  const key = raw ? await lookupApiKey(raw) : null;
  if (!key) {
    return c.json({ error: "Unauthorized — a valid Bearer API key is required (etk_...)" }, 401);
  }
  if (key.expiresAt && key.expiresAt.getTime() <= Date.now()) {
    return c.json({ error: "API key expired" }, 401);
  }
  // Whatever changes something is on the same record as what people do.
  const record = async (outcome: string) => {
    if (c.req.method === "GET") return;
    await recordAudit(
      { req: c.req.raw, ip: clientAddress(c.req.raw, socketAddress(c)) },
      {
        userId: null,
        email: `API: ${key.name}`,
        orgId: key.orgId,
        procedure: `${c.req.method} ${c.req.path}`.slice(0, 128),
        summary: `${outcome}${digest(await c.req.json().catch(() => undefined))}`,
      },
    );
  };
  const coarse = requiredScope(c.req.method);
  const extra = endpointScope(c.req.method, c.req.path);
  for (const scope of extra ? [coarse, extra] : [coarse]) {
    if (scopesOf(key).includes(scope)) continue;
    await record(`DENIED(${scope}): `);
    return c.json({ error: `API key lacks required scope: ${scope}` }, 403);
  }

  // §9.13: rate limit per (key, scope). Charged against the MOST SPECIFIC
  // scope the route needs, so a telemetry range scan is not paid for out of
  // the same budget as a /sites lookup — the two do not cost the same, and one
  // shared allowance would have to be set at the price of the dearer call.
  //
  // After authentication on purpose: an unauthenticated request never reaches
  // a bucket, so nobody can exhaust a key's quota by guessing at its id.
  const chargedScope: string = extra ?? coarse;
  const rate = await consume(key.id, chargedScope, new Date());
  c.header("X-RateLimit-Limit", String(rate.limit));
  c.header("X-RateLimit-Remaining", String(rate.remaining));
  c.header("X-RateLimit-Scope", chargedScope);
  if (!rate.allowed) {
    c.header("Retry-After", String(rate.retryAfterSec));
    return c.json(
      {
        error: `Rate limit exceeded for scope '${chargedScope}' (${rate.limit}/min)`,
        retryAfter: rate.retryAfterSec,
      },
      429,
    );
  }

  // scopes are exposed on the context for debugging only — never log the raw key.
  c.set("apiKey", { id: key.id, name: key.name, orgId: key.orgId, scopes: key.scopes });
  await next();
  await record(c.res.ok ? "" : `FAILED(${c.res.status}): `);
});

// §9.13: the machine-readable contract. Behind the key like every other route:
// an integrator has a key by the time they need the spec, and an open endpoint
// enumerating the surface is a gift to anyone probing. It is generated from
// ./openapi.ts, which a test keeps in step with the routes registered here.
restV1.get("/openapi.json", (c) => c.json(openApiSpec()));

// v8/D2 multitenancy: every REST read is scoped to the key's org (keys are
// backfilled to Default Org, so legacy integrations are unaffected).
restV1.get("/sites", async (c) => {
  const db = getDb();
  const rows = await db
    .select()
    .from(sites)
    .where(eq(sites.orgId, c.get("apiKey").orgId ?? -1))
    .orderBy(sites.name);
  return c.json({ sites: rows });
});

// ─── Pagination ──────────────────────────────────────────────────────────────
// Opt-in and strictly additive: without a `limit` parameter these endpoints
// return exactly what they always returned, so existing integrations cannot
// start silently losing rows. With `limit`, the response carries `nextCursor`
// (null when the page is the last one) to pass back as `cursor`.
//
// Keyset, not OFFSET: the alarm table grows continuously, and an offset page
// skips or repeats rows whenever something is inserted between requests.
const MAX_PAGE = 500;

export function pageLimit(raw: string | undefined): number | null {
  if (raw === undefined) return null;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 1) return null;
  return Math.min(n, MAX_PAGE);
}

// Alarms are ordered by (triggeredAt desc, id desc), so the cursor has to
// carry both: many alarms can share a timestamp.
export function parseAlarmCursor(raw: string | undefined): { ts: Date; id: number } | null {
  if (!raw) return null;
  const [msPart, idPart] = raw.split("_");
  // Both halves must be present and non-empty: Number("") is 0, so a bare "_"
  // would otherwise parse as a valid cursor at the epoch.
  if (!msPart || !idPart) return null;
  const ms = Number(msPart);
  const id = Number(idPart);
  if (!Number.isFinite(ms) || !Number.isInteger(id)) return null;
  return { ts: new Date(ms), id };
}

restV1.get("/devices", async (c) => {
  const db = getDb();
  const limit = pageLimit(c.req.query("limit"));
  const rawCursor = c.req.query("cursor");
  const cursorId = rawCursor === undefined ? null : Number(rawCursor);
  if (cursorId !== null && !Number.isInteger(cursorId)) {
    return c.json({ error: "cursor must be a device id" }, 400);
  }
  // Contract core (v8/D2): { id, name, model, deviceType, siteId, gatewayId,
  // status } — plus backward-compatible extras (gateway context, effectiveSiteId).
  // No await here: the query builder has to stay a builder so the paginated
  // branch can still attach .limit(). Awaiting it first turns it into the row
  // array and the limit is no longer available.
  const query = db
    .select({
      id: meters.id,
      name: meters.name,
      model: meters.model,
      deviceType: meters.deviceType,
      siteId: meters.siteId,
      gatewayId: meters.gatewayId,
      status: meters.status,
      modbusAddress: meters.modbusAddress,
      gatewayUid: gateways.uid,
      gatewayModel: gateways.model,
      gatewayStatus: gateways.status,
      gatewaySiteId: gateways.siteId,
    })
    .from(meters)
    .leftJoin(gateways, eq(meters.gatewayId, gateways.id))
    .where(
      and(
        eq(meters.orgId, c.get("apiKey").orgId ?? -1),
        cursorId === null ? undefined : gt(meters.id, cursorId),
      ),
    )
    .orderBy(meters.id);
  // limit + 1 is the has-more probe: one row beyond the page is fetched and
  // then dropped, which avoids a second COUNT query.
  const page = limit === null ? await query : await query.limit(limit + 1);
  const hasMore = limit !== null && page.length > limit;
  const items = hasMore ? page.slice(0, limit) : page;
  // v6 coalesce rule: a meter's effective site = own site ?? gateway's site.
  const withSite = items.map((r) => ({ ...r, model: modelName(r.model), effectiveSiteId: r.siteId ?? r.gatewaySiteId ?? null }));
  if (limit === null) return c.json({ devices: withSite });
  return c.json({
    devices: withSite,
    nextCursor: hasMore ? String(items[items.length - 1].id) : null,
  });
});

restV1.get("/devices/:id/latest", async (c) => {
  const device = await deviceAsked(c);
  if (!device) return c.json({ error: "device not found" }, 404);
  const { id } = device;
  const newest = (await newestOf([id])).get(id);
  const iso = (ms: number) => new Date(ms).toISOString();
  const rejected = Object.fromEntries(Object.entries(newest?.rejected ?? {}).map(([key, r]) => [key, { ...r, at: iso(r.at) }]));
  const readings = Object.entries(newest?.readings ?? {});
  if (readings.length === 0) return c.json({ deviceId: id, ts: null, values: {}, times: {}, rejected, latest: null });
  const ts = iso(Math.max(...readings.map(([, r]) => r.at)));
  const values = Object.fromEntries(readings.map(([key, r]) => [key, r.value]));
  // Not every metric comes every time: `times` says how old each value is.
  const times = Object.fromEntries(readings.map(([key, r]) => [key, iso(r.at)]));
  // `latest` is from before v8, for whoever still reads it.
  return c.json({ deviceId: id, ts, values, times, rejected, latest: { ts, values } });
});

const MAX_RANGE_MS = 31 * 86_400_000;

/** The time that is asked for, in whole buckets from midnight UTC, or what is
 *  wrong with it. */
function askedTime(c: Context<Vars>, bucket: { least: number; usual: number }) {
  const [fromRaw, toRaw, bucketRaw] = ["from", "to", "bucketMin"].map((name) => c.req.query(name));
  if (!fromRaw || !toRaw) return "from and to query params (ISO8601) are required";
  const from = Date.parse(fromRaw);
  const to = Date.parse(toRaw);
  if (!Number.isFinite(from) || !Number.isFinite(to)) return "unparsable from/to — use ISO8601";
  if (from >= to) return "from must be before to";
  if (to - from > MAX_RANGE_MS) return "range must not exceed 31 days";
  const bucketMin = bucketRaw === undefined ? bucket.usual : Number(bucketRaw);
  if (!Number.isInteger(bucketMin) || bucketMin < bucket.least || bucketMin > 1440) return `bucketMin must be an integer in ${bucket.least}..1440`;
  const ms = bucketMin * 60_000;
  const first = Math.floor(from / ms);
  return {
    from: new Date(from).toISOString(),
    to: new Date(to).toISOString(),
    bucketMin,
    /** One more than there are buckets. */
    edges: Array.from({ length: Math.ceil(to / ms) - first + 1 }, (_, i) => (first + i) * ms),
  };
}

/** The device with the id of the path, if it belongs to the key's organisation. */
async function deviceAsked(c: Context<Vars>) {
  const id = Number(c.req.param("id"));
  if (!Number.isInteger(id)) return null;
  const [device] = await getDb()
    .select({ id: meters.id, deviceType: meters.deviceType })
    .from(meters)
    .where(and(eq(meters.id, id), eq(meters.orgId, c.get("apiKey").orgId ?? -1)))
    .limit(1);
  return device ?? null;
}

const rounded = (x: number | null | undefined, digits: number): number | null => (x == null ? null : Number(x.toFixed(digits)));

// v8/D2: energy by intervals, for ERP and billing.
restV1.get("/devices/:id/energy", async (c) => {
  const time = askedTime(c, { least: 15, usual: 60 });
  if (typeof time === "string") return c.json({ error: time }, 400);
  const device = await deviceAsked(c);
  if (!device) return c.json({ error: "device not found" }, 404);
  const { edges, ...asked } = time;
  const power = PRIMARY_POWER_KEY[asDeviceType(device.deviceType)];
  const [energies, course] = await Promise.all([
    energyOf([device], edges),
    seriesOf(device.id, [power], edges[0], edges.at(-1)!, time.bucketMin * 60),
  ]);
  const powerAt = new Map(course.map((p) => [p.start, p.values[power]?.[0]]));
  return c.json({
    deviceId: device.id,
    ...asked,
    buckets: edges.slice(0, -1).map((start, i) => {
      const e = energies.get(device.id)?.[i] ?? {};
      const qualities = Object.values(e).map((x) => x.quality);
      return {
        ts: new Date(start).toISOString(),
        ...Object.fromEntries(ENERGY_FLOWS.map((flow) => [flow, rounded(e[flow]?.kwh, 3)])),
        avgPowerKw: rounded(powerAt.get(start), 3),
        quality: qualities.length === 0 || qualities.every((q) => q === "missing") ? "missing" : qualities.every((q) => q === "measured") ? "measured" : "estimated",
      };
    }),
  });
});

// audit wave 4 (Task 4): the course of some metrics. Every bucket is there, the
// empty ones with nulls and samples 0: "no data" and "the battery was idle" must
// not look the same.
const TELEMETRY_MAX_KEYS = 16;
restV1.get("/devices/:id/telemetry", async (c) => {
  const time = askedTime(c, { least: 1, usual: 15 });
  if (typeof time === "string") return c.json({ error: time }, 400);
  const keys = [...new Set((c.req.query("keys") ?? "").split(",").map((k) => k.trim()).filter(Boolean))];
  if (keys.length < 1 || keys.length > TELEMETRY_MAX_KEYS) {
    return c.json({ error: `keys must contain 1..${TELEMETRY_MAX_KEYS} comma-separated metric keys` }, 400);
  }
  // Metric names become part of the query: this keeps anything else out.
  const bad = keys.find((k) => !METRIC_KEY_RE.test(k));
  if (bad !== undefined) return c.json({ error: `invalid metric key ${JSON.stringify(bad)} — keys must match ${METRIC_KEY_RE}` }, 400);
  const device = await deviceAsked(c);
  if (!device) return c.json({ error: "device not found" }, 404);
  const { edges, ...asked } = time;
  const course = new Map((await seriesOf(device.id, keys, edges[0], edges.at(-1)!, time.bucketMin * 60)).map((p) => [p.start, p]));
  return c.json({
    deviceId: device.id,
    ...asked,
    keys,
    buckets: edges.slice(0, -1).map((start) => {
      const p = course.get(start);
      return {
        ts: new Date(start).toISOString(),
        values: Object.fromEntries(keys.map((k) => [k, p?.values[k]?.[0] ?? null])),
        samples: p?.samples ?? 0,
        ...(p?.estimated ? { estimated: true } : {}),
      };
    }),
  });
});

// ─── v9 Contract A: EMS plans (VoltTrade ERP optimizer → VoltTrade Cloud execution) ────
// A plan is a time-boxed step-function setpoint series for one BESS meter.
// Sign convention: kw > 0 = discharge, kw < 0 = charge, 0 = idle (matches the
// control-register semantics "+ = discharge"). validFrom/validTo are ISO8601;
// they are stored UTC-naive (project convention — always via utcStr, never
// through driver Date serialization which follows the host timezone).
// audit wave 6: optional minSoc/maxSoc (0–100, minSoc < maxSoc when both are
// present) are persisted and enforced fail-closed by the EMS controller.
const PLAN_MAX_SPAN_MS = 48 * 3_600_000;
const PLAN_MAX_SETPOINTS = 192;
/** Against mistakes with the unit only: what a battery can do its profile says. */
const PLAN_MAX_ABS_KW = 100_000;

const utcStr = (d: Date) => d.toISOString().slice(0, 19).replace("T", " ");

interface PlanSetpoint {
  ts: string;
  kw: number;
}

interface PlanRow {
  id: number;
  meterId: number;
  orgId: number;
  source: string;
  validFrom: string;
  validTo: string;
  setpoints: PlanSetpoint[] | string;
  minSoc: number | null;
  maxSoc: number | null;
  status: string;
  createdAt: string;
}

const PLAN_COLS = sql`id, meter_id as meterId, org_id as orgId, source,
  date_format(valid_from, '%Y-%m-%dT%H:%i:%sZ') as validFrom,
  date_format(valid_to, '%Y-%m-%dT%H:%i:%sZ') as validTo,
  setpoints, min_soc as minSoc, max_soc as maxSoc, status,
  date_format(created_at, '%Y-%m-%dT%H:%i:%sZ') as createdAt`;

// audit wave 6: optional SoC limits on a plan (fail-closed enforcement in the
// EMS controller; blocked setpoint → idle 0 kW). null/absent = no limit.
// Each limit must be in [0, 100]; when both are present minSoc < maxSoc.
function parseSocLimit(v: unknown): number | null | "invalid" {
  if (v === undefined || v === null) return null;
  if (typeof v !== "number" || !Number.isFinite(v) || v < 0 || v > 100) return "invalid";
  return v;
}

function normalizePlan(row: PlanRow) {
  return {
    ...row,
    setpoints: parseJson(row.setpoints),
  };
}

restV1.put("/devices/:id/ems-plan", async (c) => {
  const id = Number(c.req.param("id"));
  if (!Number.isFinite(id)) return c.json({ error: "invalid device id" }, 400);
  const org = c.get("apiKey").orgId ?? -1;
  const db = getDb();
  const dev = await db
    .select({ id: meters.id, controllable: deviceProfiles.controllable })
    .from(meters)
    .leftJoin(deviceProfiles, eq(deviceProfiles.model, meters.model))
    .where(and(eq(meters.id, id), eq(meters.orgId, org)))
    .limit(1);
  if (dev.length === 0) return c.json({ error: "device not found" }, 404);

  let body: unknown;
  try {
    body = await c.req.json();
  } catch {
    return c.json({ error: "a JSON body is required" }, 400);
  }
  const b = body as { validFrom?: unknown; validTo?: unknown; source?: unknown; setpoints?: unknown };
  const fromMs = typeof b.validFrom === "string" ? Date.parse(b.validFrom) : NaN;
  const toMs = typeof b.validTo === "string" ? Date.parse(b.validTo) : NaN;
  if (!Number.isFinite(fromMs) || !Number.isFinite(toMs)) {
    return c.json({ error: "validFrom and validTo (ISO8601) are required" }, 400);
  }
  if (toMs <= fromMs) return c.json({ error: "validTo must be after validFrom" }, 400);
  if (toMs - fromMs > PLAN_MAX_SPAN_MS) return c.json({ error: "plan span must not exceed 48h" }, 400);
  let source = "unknown";
  if (b.source !== undefined) {
    if (typeof b.source !== "string" || b.source.length === 0 || b.source.length > 64) {
      return c.json({ error: "source must be a string of at most 64 characters" }, 400);
    }
    source = b.source;
  }
  if (!Array.isArray(b.setpoints) || b.setpoints.length < 1 || b.setpoints.length > PLAN_MAX_SETPOINTS) {
    return c.json({ error: `setpoints must be an array of 1..${PLAN_MAX_SETPOINTS} entries` }, 400);
  }
  const setpoints: PlanSetpoint[] = [];
  let prevMs = -Infinity;
  for (const raw of b.setpoints as Array<{ ts?: unknown; kw?: unknown }>) {
    const tsMs = raw && typeof raw.ts === "string" ? Date.parse(raw.ts) : NaN;
    const kw = raw && typeof raw.kw === "number" ? raw.kw : NaN;
    if (!Number.isFinite(tsMs)) return c.json({ error: "every setpoint needs an ISO8601 ts" }, 400);
    if (!Number.isFinite(kw) || Math.abs(kw) > PLAN_MAX_ABS_KW) {
      return c.json({ error: `every setpoint kw must be finite with |kw| <= ${PLAN_MAX_ABS_KW}` }, 400);
    }
    if (tsMs < prevMs) return c.json({ error: "setpoints must be sorted non-descending by ts" }, 400);
    if (tsMs < fromMs || tsMs > toMs) return c.json({ error: "every setpoint ts must lie within [validFrom, validTo]" }, 400);
    prevMs = tsMs;
    setpoints.push({ ts: new Date(tsMs).toISOString(), kw });
  }

  // audit wave 6: optional SoC limits (camelCase numbers; ERP/Lovable maps
  // asset soc_min_pct/soc_max_pct → minSoc/maxSoc). 400 on out-of-range or
  // minSoc >= maxSoc; null/absent = no limit.
  const bb = b as { minSoc?: unknown; maxSoc?: unknown };
  const minSoc = parseSocLimit(bb.minSoc);
  const maxSoc = parseSocLimit(bb.maxSoc);
  if (minSoc === "invalid" || maxSoc === "invalid") {
    return c.json({ error: "minSoc/maxSoc must be numbers in [0, 100] (or null)" }, 400);
  }
  if (minSoc !== null && maxSoc !== null && minSoc >= maxSoc) {
    return c.json({ error: "minSoc must be less than maxSoc" }, 400);
  }

  // Upsert/supersede semantics: any active plan of this meter overlapping
  // [validFrom, validTo) is superseded, then the new plan is inserted active.
  const vf = utcStr(new Date(fromMs));
  const vt = utcStr(new Date(toMs));
  const sup = await db.execute(
    sql`update ems_plans set status = 'superseded' where meter_id = ${id} and status = 'active' and valid_from < ${vt} and valid_to > ${vf}`,
  );
  const superseded = Number((sup[0] as { affectedRows?: number }).affectedRows ?? 0);
  const ins = await db.execute(
    sql`insert into ems_plans (meter_id, org_id, source, valid_from, valid_to, setpoints, min_soc, max_soc, status) values (${id}, ${org}, ${source}, ${vf}, ${vt}, ${JSON.stringify(setpoints)}, ${minSoc}, ${maxSoc}, 'active')`,
  );
  const planId = Number((ins[0] as { insertId?: number }).insertId ?? 0);
  // Accepted all the same — the controller stays inside what the device can do —
  // but whoever made the plan should know that it will not come out as sent.
  const power = powerChannel((dev[0].controllable ?? {}) as ControllableMap);
  const warnings: string[] = [];
  if (!power) warnings.push("the device's profile has no power setpoint: the plan cannot be carried out");
  else if (setpoints.some((s) => s.kw > power.maxKw || s.kw < power.minKw)) {
    warnings.push(`setpoints beyond ${power.minKw}..${power.maxKw} kW will be limited to it`);
  }
  return c.json({ planId, status: "active" as const, superseded, minSoc, maxSoc, warnings }, 200);
});

restV1.get("/devices/:id/ems-plan", async (c) => {
  const id = Number(c.req.param("id"));
  if (!Number.isFinite(id)) return c.json({ error: "invalid device id" }, 400);
  const org = c.get("apiKey").orgId ?? -1;
  const db = getDb();
  const dev = await db
    .select({ id: meters.id })
    .from(meters)
    .where(and(eq(meters.id, id), eq(meters.orgId, org)))
    .limit(1);
  if (dev.length === 0) return c.json({ error: "device not found" }, 404);

  const now = utcStr(new Date());
  // Active plan covering now (latest created_at wins — overlap is already
  // prevented by the supersede semantics), else the next upcoming active plan.
  const cur = await db.execute(
    sql`select ${PLAN_COLS} from ems_plans where meter_id = ${id} and status = 'active' and valid_from <= ${now} and valid_to >= ${now} order by created_at desc, id desc limit 1`,
  );
  let plan = (cur[0] as unknown as PlanRow[])[0] ?? null;
  if (!plan) {
    const next = await db.execute(
      sql`select ${PLAN_COLS} from ems_plans where meter_id = ${id} and status = 'active' and valid_from > ${now} order by valid_from asc, id asc limit 1`,
    );
    plan = (next[0] as unknown as PlanRow[])[0] ?? null;
  }
  return c.json({ plan: plan ? normalizePlan(plan) : null });
});

// ─── Tariffs: prices for the built-in optimizer ──────────────────────────────
restV1.get("/tariffs", async (c) => {
  const rows = await getDb()
    .select({ id: tariffs.id, name: tariffs.name, siteId: tariffs.siteId, currency: tariffs.currency, timezone: tariffs.timezone, enabled: tariffs.enabled })
    .from(tariffs)
    .where(eq(tariffs.orgId, c.get("apiKey").orgId ?? -1))
    .orderBy(tariffs.id);
  return c.json({ tariffs: rows });
});

const isPrice = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v) && Math.abs(v) <= 10_000;

restV1.put("/tariffs/:id/prices", async (c) => {
  const id = Number(c.req.param("id"));
  if (!Number.isInteger(id)) return c.json({ error: "invalid tariff id" }, 400);
  const [tariff] = await getDb()
    .select({ id: tariffs.id })
    .from(tariffs)
    .where(and(eq(tariffs.id, id), eq(tariffs.orgId, c.get("apiKey").orgId ?? -1)))
    .limit(1);
  if (!tariff) return c.json({ error: "tariff not found" }, 404);
  const body = (await c.req.json().catch(() => null)) as { source?: unknown; prices?: unknown } | null;
  if (!body || !Array.isArray(body.prices) || body.prices.length < 1 || body.prices.length > MAX_PRICES) {
    return c.json({ error: `prices must be an array of 1..${MAX_PRICES} entries` }, 400);
  }
  if (body.source !== undefined && (typeof body.source !== "string" || body.source.length < 1 || body.source.length > 64)) {
    return c.json({ error: "source must be a string of at most 64 characters" }, 400);
  }
  const prices: ImportedPrice[] = [];
  for (const [i, raw] of (body.prices as Array<{ start?: unknown; importPrice?: unknown; exportPrice?: unknown } | null>).entries()) {
    const start = typeof raw?.start === "string" ? new Date(raw.start) : null;
    if (!start || Number.isNaN(start.getTime())) return c.json({ error: `prices[${i}].start must be an ISO8601 time` }, 400);
    const exportPrice = raw?.exportPrice ?? null;
    if (!isPrice(raw?.importPrice) || (exportPrice !== null && !isPrice(exportPrice))) {
      return c.json({ error: `prices[${i}]: importPrice (and exportPrice, or null) must be a price per kWh` }, 400);
    }
    prices.push({ start, importPrice: raw.importPrice, exportPrice });
  }
  return c.json({ imported: await importPrices(id, body.source ?? "api", prices) });
});

restV1.get("/alarms", async (c) => {
  const status = c.req.query("status") ?? "active";
  const valid = ["active", "acknowledged", "resolved", "all"];
  if (!valid.includes(status)) return c.json({ error: `status must be one of ${valid.join("|")}` }, 400);
  const cols = {
    id: alarms.id,
    meterId: alarms.meterId,
    gatewayId: alarms.gatewayId,
    metric: alarms.metric,
    value: alarms.value,
    threshold: alarms.threshold,
    severity: alarms.severity,
    message: alarms.message,
    status: alarms.status,
    triggeredAt: alarms.triggeredAt,
    acknowledgedAt: alarms.acknowledgedAt,
    resolvedAt: alarms.resolvedAt,
  };
  const limit = pageLimit(c.req.query("limit"));
  const rawCursor = c.req.query("cursor");
  if (rawCursor !== undefined && parseAlarmCursor(rawCursor) === null) {
    return c.json({ error: "cursor must be <triggeredAtMs>_<id>" }, 400);
  }
  const cursor = parseAlarmCursor(rawCursor);
  // Keyset on the full sort key: alarms raised in the same sweep share a
  // timestamp, so paging on the timestamp alone would drop or repeat them.
  const after = cursor
    ? or(
        lt(alarms.triggeredAt, cursor.ts),
        and(eq(alarms.triggeredAt, cursor.ts), lt(alarms.id, cursor.id)),
      )
    : undefined;
  const take = limit ?? 500;
  const rows = await getDb()
    .select(cols)
    .from(alarms)
    .where(
      and(
        status === "all" ? undefined : eq(alarms.status, status as "active" | "acknowledged" | "resolved"),
        await visibleAlarms({ orgId: c.get("apiKey").orgId, isSuperadmin: false }),
        after,
      ),
    )
    .orderBy(desc(alarms.triggeredAt), desc(alarms.id))
    .limit(take + 1);
  const hasMore = rows.length > take;
  const items = hasMore ? rows.slice(0, take) : rows;
  if (limit === null) return c.json({ alarms: items });
  const last = items[items.length - 1];
  return c.json({
    alarms: items,
    nextCursor: hasMore && last ? `${new Date(last.triggeredAt).getTime()}_${last.id}` : null,
  });
});

// What has happened: states of devices, alarms and commands in one order.
// Always in pages: there is no end to it.
restV1.get("/events", async (c) => {
  const orgId = c.get("apiKey").orgId ?? -1;
  const { kinds: kindsRaw, device, site, from: fromRaw, to: toRaw, cursor: cursorRaw, limit: limitRaw } = c.req.query();
  const kinds = kindsRaw === undefined ? [...EVENT_KINDS] : kindsRaw.split(",").map((k) => k.trim());
  const isKind = (k: string): k is EventKind => (EVENT_KINDS as readonly string[]).includes(k);
  if (!kinds.every(isKind)) return c.json({ error: `kinds must be some of ${EVENT_KINDS.join(",")}` }, 400);
  const time = (raw: string | undefined) => (raw === undefined ? undefined : new Date(raw));
  const [from, to] = [time(fromRaw), time(toRaw)];
  if ([from, to].some((t) => t && Number.isNaN(t.getTime()))) return c.json({ error: "unparsable from/to — use ISO8601" }, 400);
  const cursor = cursorRaw === undefined ? null : asCursor(cursorRaw);
  if (cursorRaw !== undefined && cursor === null) return c.json({ error: "cursor must be the nextCursor of the page before" }, 400);
  const limit = limitRaw === undefined ? 100 : pageLimit(limitRaw);
  if (limit === null) return c.json({ error: `limit must be an integer in 1..${MAX_PAGE}` }, 400);

  const db = getDb();
  const [meterId, siteId] = [device, site].map((raw) => (raw === undefined ? undefined : Number(raw)));
  if (meterId !== undefined) {
    const [own] = Number.isInteger(meterId) ? await db.select({ id: meters.id }).from(meters).where(and(eq(meters.id, meterId), eq(meters.orgId, orgId))) : [];
    if (!own) return c.json({ error: "device not found" }, 404);
  }
  if (siteId !== undefined) {
    const [own] = Number.isInteger(siteId) ? await db.select({ id: sites.id }).from(sites).where(and(eq(sites.id, siteId), eq(sites.orgId, orgId))) : [];
    if (!own) return c.json({ error: "site not found" }, 404);
  }
  const page = await events({ orgId, isSuperadmin: false }, { kinds, meterId, siteId, from, to, cursor, limit });
  return c.json({
    events: page.events.map(({ organization: _, ...e }) => ({ ...e, text: eventText(e, "en") })),
    nextCursor: page.next,
  });
});
