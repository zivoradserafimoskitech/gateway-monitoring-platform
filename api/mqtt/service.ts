// MQTT ingestion service.
//
// - If MQTT_URL is set, connects to that broker (the production broker your
//   G30/C30 gateways are pointed at).
// - Otherwise connects to mqtt://127.0.0.1:MQTT_EMBEDDED_PORT (default 1883),
//   served in development by `npx tsx scripts/broker.ts` (aedes).
//
// Routing: every uplink message is matched to a gateway by the UID segment of its
// topic (auto-provisions unknown gateways), then decoded as G30 JSON or C30 raw
// Modbus RTU depending on the gateway's transport.
import mqtt, { type MqttClient } from "mqtt";
import { eq, and, exists, lt, inArray, sql } from "drizzle-orm";
import { getDb } from "../queries/connection";
import { gateways, meters, alarms, alarmRules, commands, deviceRegistrations } from "@db/schema";
import type { Gateway } from "@db/schema";
import { defaultTopicPrefix, defaultTransport, downlinkTopic } from "@contracts/topics";
import { handleG30Message, handleC30Frame, getRegisterMaps, meterCache } from "./handlers";
import { buildReadRequest } from "../modbus";
import { ended, enqueue, pump } from "./c30-bus";
import { readRequests, startC30Loop } from "./c30-loop";
import { publishDownlink, setPublisher } from "./publish";
import { getTelemetryStats } from "../telemetry";
import { markGatewaySeen } from "./liveness";
import { offlineThresholdMs } from "./offline";
import { closeAlarms, openAlarm } from "../alarms/system";
import { closeLostCommands } from "../control/execute";
import { parseDefaultOrgId, resolveProvisionTarget } from "./provision-org";
import { brokerUrls, configuredTopics, NOT_SUBSCRIBED, subscribeUplinks, type SubscriptionState } from "./subscribe";

const OFFLINE_AFTER_MS = 120_000;
const SWEEP_INTERVAL_MS = 30_000;

interface MqttService {
  /** null until the database has answered once — see startMqttService. */
  client: MqttClient | null;
  brokerPort: number | null;
  startedAt: Date;
  messagesIn: number;
  lastMessageAt: Date | null;
  lastError: string | null;
  subscription: SubscriptionState;
}

declare global {
   
  var __enertrekMqtt: MqttService | undefined;
   
  var __enertrekSweep: NodeJS.Timeout | undefined;
}

// Gateway rows are cached — otherwise every MQTT message costs a lookup query.
const gwCache = new Map<string, { at: number; gw: Gateway }>();
const GW_CACHE_TTL_MS = 300_000;

async function findGatewayByUid(uid: string): Promise<Gateway | null> {
  const cached = gwCache.get(uid);
  if (cached && Date.now() - cached.at < GW_CACHE_TTL_MS) return cached.gw;
  const db = getDb();
  const rows = await db.select().from(gateways).where(eq(gateways.uid, uid)).limit(1);
  const gw = rows[0] ?? null;
  if (gw) gwCache.set(uid, { at: Date.now(), gw });
  return gw;
}

// Routers must call this after gateway update/delete — otherwise the 5-min
// cache keeps serving stale (or deleted) rows to the ingestion path (#16).
export function evictGatewayCache(uid?: string): void {
  if (uid === undefined) {
    gwCache.clear();
    return;
  }
  gwCache.delete(uid);
}

// UIDs rejected while auto-provisioning is disabled (log-once throttle).
const deniedUids = new Set<string>();

async function ensureGateway(uid: string, topic: string): Promise<Gateway | null> {
  const existing = await findGatewayByUid(uid);
  if (existing) return existing;

  // Auto-provisioning can be disabled so rogue devices can't inject
  // themselves into the fleet merely by publishing with a fresh UID.
  if ((process.env.MQTT_AUTO_PROVISION ?? "1") !== "1") {
    if (!deniedUids.has(uid)) {
      deniedUids.add(uid);
      console.warn(`[mqtt] auto-provision disabled; ignoring unknown gateway uid=${uid}`);
    }
    return null;
  }

  // Auto-provision: a gateway we've never seen just published to us.
  const firstSeg = topic.split("/")[0];
  const model = firstSeg === "d2g" ? ("C30" as const) : ("G30" as const);
  const db = getDb();
  // §1.4: decide the tenant BEFORE the insert. Without this every
  // auto-provisioned gateway landed with org_id NULL, which under org scoping
  // means invisible to every tenant — the device ingests into a database
  // nobody can see. A pre-registered UID wins; otherwise a single-tenant
  // installation can name its one org; otherwise the device stays unclaimed
  // and shows up in the superadmin queue.
  const registration = await db
    .select({ id: deviceRegistrations.id, orgId: deviceRegistrations.orgId, siteId: deviceRegistrations.siteId })
    .from(deviceRegistrations)
    .where(eq(deviceRegistrations.uid, uid))
    .limit(1);
  const target = resolveProvisionTarget(registration[0] ?? null, parseDefaultOrgId(process.env.MQTT_DEFAULT_ORG_ID));
  try {
    const inserted = await db
      .insert(gateways)
      .values({
        uid,
        name: `${model} ${uid}`,
        model,
        transport: defaultTransport(model),
        topicPrefix: defaultTopicPrefix(model),
        status: "online",
        lastSeenAt: new Date(),
        orgId: target.orgId,
        siteId: target.siteId,
      })
      .$returningId();
    const rows = await db.select().from(gateways).where(eq(gateways.id, inserted[0].id)).limit(1);
    console.log(
      `[mqtt] auto-provisioned gateway ${model} uid=${uid} org=${target.orgId ?? "none"} (${target.source})`,
    );
    // Close the registration so the list distinguishes "waiting for hardware"
    // from "arrived". Best effort: failing to tick the row must never cost the
    // device its provisioning.
    if (registration[0]) {
      try {
        await db
          .update(deviceRegistrations)
          .set({ claimedAt: new Date(), gatewayId: inserted[0].id })
          .where(eq(deviceRegistrations.id, registration[0].id));
      } catch (e) {
        console.warn(`[mqtt] could not mark registration ${uid} claimed:`, e);
      }
    }
    gwCache.set(uid, { at: Date.now(), gw: rows[0] });
    return rows[0];
  } catch {
    // Concurrent first messages raced the insert — re-read the winner
    const raced = await findGatewayByUid(uid);
    if (raced) return raced;
    throw new Error(`Failed to provision gateway ${uid}`);
  }
}

function uidFromAnyTopic(topic: string): string | null {
  const parts = topic.split("/").filter(Boolean);
  if (parts.length < 2) return null;
  // d2g/{uid}[/...] — uid is the segment right after the d2g prefix
  if (parts[0] === "d2g") return parts[1];
  // {prefix}/{uid} — uid is the last segment for G30-style topics
  return parts[parts.length - 1];
}

// Liveness goes to the batched tracker — zero DB queries in the hot path.
function markSeen(gateway: Gateway): void {
  const now = new Date();
  markGatewaySeen(gateway.id, now);
  gateway.status = "online";
  gateway.lastSeenAt = now;
}

async function onMessage(topic: string, payload: Buffer): Promise<void> {
  const svc = globalThis.__enertrekMqtt;
  if (svc) {
    svc.messagesIn++;
    svc.lastMessageAt = new Date();
  }
  try {
    if (topic.startsWith("g2d/")) return; // our own downlink echo, ignore
    const uid = uidFromAnyTopic(topic);
    if (!uid) return;
    const gateway = await ensureGateway(uid, topic);
    if (!gateway) return;
    await markSeen(gateway);

    // v8/D5: OTA ack frames (d2g/<uid>/ota) are management traffic, not
    // telemetry — route to the OTA manager before the telemetry decoders.
    if (topic.endsWith("/ota")) {
      const { handleOtaAck } = await import("../ota/manager");
      await handleOtaAck(gateway, payload);
      return;
    }

    if (gateway.transport === "transparent") {
      const result = await handleC30Frame(gateway, payload);
      if (!result.decoded) {
        console.log(`[mqtt] C30 frame not decoded uid=${uid} len=${payload.length}`);
      }
    } else {
      const result = await handleG30Message(gateway, payload.toString("utf8"));
      if (result.readings === 0) {
        console.log(`[mqtt] G30 payload had no readings uid=${uid}`);
      }
    }
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (svc) svc.lastError = msg;
    console.error(`[mqtt] message handling error on ${topic}:`, msg);
  }
}

async function offlineSweep(): Promise<void> {
  try {
    const db = getDb();
    const cutoff = new Date(Date.now() - OFFLINE_AFTER_MS);

    // Gateways inherit the slowest poll interval of their meters (#2): a
    // gateway whose devices report hourly must not flap at the 120 s floor.
    const maxIntervalRows = await db
      .select({ gatewayId: meters.gatewayId, maxInterval: sql<number>`max(${meters.pollIntervalSec})` })
      .from(meters)
      .groupBy(meters.gatewayId);
    const gwMaxInterval = new Map<number, number>(
      maxIntervalRows.map((r) => [r.gatewayId, Number(r.maxInterval) || 60]),
    );
    const onlineGateways = await db
      .select()
      .from(gateways)
      .where(and(eq(gateways.status, "online"), lt(gateways.lastSeenAt, cutoff)));
    const staleGateways = onlineGateways.filter(
      (gw) =>
        Date.now() - new Date(gw.lastSeenAt!).getTime() >
        offlineThresholdMs(gwMaxInterval.get(gw.id) ?? 60),
    );
    for (const gw of staleGateways) {
      await db.update(gateways).set({ status: "offline" }).where(eq(gateways.id, gw.id));
      await openAlarm({
        gatewayId: gw.id,
        metric: "gatewayOffline",
        severity: "critical",
        message: `Gateway ${gw.name} (${gw.uid}) went offline`,
      });
    }

    // Per-device thresholds (#2): a meter on a 3600 s poll interval must not
    // flap offline at the 120 s floor — threshold = max(120s, 2.5×interval).
    const onlineMeters = await db
      .select({
        id: meters.id,
        name: meters.name,
        gatewayId: meters.gatewayId,
        lastSeenAt: meters.lastSeenAt,
        pollIntervalSec: meters.pollIntervalSec,
      })
      .from(meters)
      .where(eq(meters.status, "online"));
    const nowMs = Date.now();
    const staleMeters = onlineMeters.filter(
      (m) =>
        m.lastSeenAt !== null &&
        nowMs - new Date(m.lastSeenAt).getTime() > offlineThresholdMs(m.pollIntervalSec),
    );
    const staleMeterIds = staleMeters.map((m) => m.id);
    for (let i = 0; i < staleMeterIds.length; i += 500) {
      const chunk = staleMeterIds.slice(i, i + 500);
      await db.update(meters).set({ status: "offline" }).where(inArray(meters.id, chunk));
    }

    // A device that stops reporting is what operators most need to hear about.
    for (const m of staleMeters) {
      await openAlarm({
        meterId: m.id,
        gatewayId: m.gatewayId,
        metric: "meterOffline",
        severity: "warning",
        message: `Device ${m.name} stopped reporting`,
      });
    }
    // Over once they report again.
    await closeAlarms("meterOffline", exists(db.select({ one: sql`1` }).from(meters).where(and(eq(meters.id, alarms.meterId), eq(meters.status, "online")))));
    await closeAlarms("gatewayOffline", exists(db.select({ one: sql`1` }).from(gateways).where(and(eq(gateways.id, alarms.gatewayId), eq(gateways.status, "online")))));
    await closeLostCommands();
  } catch (err) {
    console.error("[mqtt] offline sweep error:", err instanceof Error ? err.message : err);
  }
}

// Seed sensible default alarm rules (EN 50160 voltage/frequency limits) on first run.
async function ensureDefaultRules(): Promise<void> {
  const db = getDb();
  const existing = await db.select({ id: alarmRules.id }).from(alarmRules).limit(1);
  if (existing.length > 0) return;
  await db.insert(alarmRules).values([
    { name: "Overvoltage", metric: "voltageL1", operator: "gt", threshold: 253, severity: "warning" },
    { name: "Undervoltage", metric: "voltageL1", operator: "lt", threshold: 207, severity: "warning" },
    { name: "Frequency high", metric: "frequencyHz", operator: "gt", threshold: 50.5, severity: "info" },
    { name: "Frequency low", metric: "frequencyHz", operator: "lt", threshold: 49.5, severity: "info" },
  ]);
  console.log("[mqtt] seeded default alarm rules");
}

// Pre-warm gateway/meter caches from the DB at startup. Without this, the first
// message wave after a restart costs a metadata query per reading — thousands of
// concurrent SELECTs against MySQL before anything gets written.
async function warmCaches(): Promise<void> {
  const db = getDb();
  const gwRows = await db.select().from(gateways);
  for (const gw of gwRows) gwCache.set(gw.uid, { at: Date.now(), gw });
  const meterRows = await db.select().from(meters);
  for (const m of meterRows) meterCache.set(`${m.gatewayId}:${m.modbusAddress}`, { at: Date.now(), meter: m });
  console.log(`[mqtt] caches warmed: ${gwRows.length} gateways, ${meterRows.length} meters`);
}

const RESUBSCRIBE_MS = 60_000;

/** Topic prefixes configured on gateways, for brokers that refuse `#`. */
async function gatewayPrefixes(): Promise<string[]> {
  const rows = await getDb().selectDistinct({ prefix: gateways.topicPrefix }).from(gateways);
  return rows.map((r) => r.prefix);
}

function connectToBroker(svc: MqttService): void {
  const externalUrl = process.env.MQTT_URL;
  const urls = externalUrl ? brokerUrls(externalUrl) : [`mqtt://127.0.0.1:${svc.brokerPort}`];
  if (!externalUrl) {
    console.log(`[mqtt] no MQTT_URL set — using dev broker at ${urls[0]} (run \`npx tsx scripts/broker.ts\`)`);
  }
  const names = urls.map((u) => (URL.canParse(u) ? new URL(u).host : u)).join(", ");

  // With several brokers the client moves to the next one on every reconnect,
  // so losing one node of the cluster costs seconds rather than the ingestion.
  const servers = urls.length > 1
    ? urls.map((u) => {
        const { hostname, port, protocol } = new URL(u);
        const tls = protocol === "mqtts:" || protocol === "ssl:";
        return { host: hostname, port: Number(port) || (tls ? 8883 : 1883), protocol: tls ? ("mqtts" as const) : ("mqtt" as const) };
      })
    : undefined;
  const options = {
    username: process.env.MQTT_USERNAME || undefined,
    password: process.env.MQTT_PASSWORD || undefined,
    clientId: `enertrek-cloud-${Math.random().toString(16).slice(2, 10)}`,
    reconnectPeriod: 5000,
    // Subscriptions are re-made in the connect handler, where refusals are seen.
    resubscribe: false,
    // 5 lets a downlink expire on the broker and makes a refused publish
    // visible. The development broker speaks only 3.1.1.
    protocolVersion: externalUrl ? (5 as const) : (4 as const),
  };
  const client = servers ? mqtt.connect({ ...options, servers }) : mqtt.connect(urls[0], options);
  svc.client = client;
  setPublisher(client);

  // v8/D6: with an EXTERNAL broker (HA multi-replica), use a shared
  // subscription so each telemetry message is delivered to exactly ONE app
  // replica (EMQX supports $share). The dev broker (aedes) does not — keep the
  // plain wildcard there; MQTT_SHARED_SUB=0 also forces it for external
  // brokers without $share support.
  const shared = !!externalUrl && process.env.MQTT_SHARED_SUB !== "0";
  const topics = configuredTopics(process.env.MQTT_TOPICS);

  let subscribing = false;
  const subscribe = async () => {
    if (subscribing || !client.connected) return;
    subscribing = true;
    try {
      const before = svc.subscription.filters.join(" ");
      svc.subscription = await subscribeUplinks(client, { shared, topics, prefixes: gatewayPrefixes });
      const now = svc.subscription.filters.join(" ");
      if (now !== before && now) console.log(`[mqtt] subscribed to ${now}`);
      if (svc.subscription.error) console.error(`[mqtt] ${svc.subscription.error}`);
    } finally {
      subscribing = false;
    }
  };

  client.on("connect", () => {
    console.log(`[mqtt] connected to ${names}`);
    svc.subscription = NOT_SUBSCRIBED;
    void subscribe();
  });
  client.on("close", () => {
    svc.subscription = NOT_SUBSCRIBED;
  });
  client.on("message", (topic, payload) => {
    void onMessage(topic, payload);
  });
  client.on("error", (err) => {
    svc.lastError = err.message;
    console.error("[mqtt] client error:", err.message);
    // A broker without MQTT 5 says so with 1 (3.1.1) or 132 (5).
    const code = (err as { code?: unknown }).code;
    if ((code === 1 || code === 132) && client.options.protocolVersion === 5) {
      console.warn("[mqtt] the broker does not speak MQTT 5 — continuing with 3.1.1; setpoints will not expire on the broker");
      client.options.protocolVersion = 4;
    }
  });
  // Ask again while something is refused (the rules may have been fixed on the
  // broker), and whenever only known prefixes could be subscribed, because a
  // gateway with a new prefix may have been added since.
  setInterval(() => {
    if (svc.subscription.error || svc.subscription.byPrefix) void subscribe();
  }, RESUBSCRIBE_MS).unref();
}

/**
 * Start ingestion. Returns at once; the connection follows as soon as the
 * database has answered.
 *
 * The database comes first because without it no message can be attributed to a
 * gateway — receiving them would only mean discarding them, and with a shared
 * subscription they would be taken from a replica that could store them. It is
 * retried for as long as it takes: this used to be a single attempt, so an app
 * container that started seconds before its database ran for weeks with a
 * healthy web UI and no ingestion.
 */
export function startMqttService(): MqttService {
  if (globalThis.__enertrekMqtt) return globalThis.__enertrekMqtt;
  const svc: MqttService = {
    client: null,
    brokerPort: process.env.MQTT_URL ? null : parseInt(process.env.MQTT_EMBEDDED_PORT || "1883", 10),
    startedAt: new Date(),
    messagesIn: 0,
    lastMessageAt: null,
    lastError: null,
    subscription: NOT_SUBSCRIBED,
  };
  globalThis.__enertrekMqtt = svc;

  void (async () => {
    for (let waitMs = 1000; ; waitMs = Math.min(waitMs * 2, 30_000)) {
      try {
        // Seeds the device profiles and default rules on a first run.
        await getRegisterMaps();
        await ensureDefaultRules();
        await warmCaches();
        break;
      } catch (err) {
        svc.lastError = "waiting for the database";
        console.warn(`[mqtt] waiting for the database (${err instanceof Error ? err.message : err})`);
        await new Promise((r) => setTimeout(r, waitMs));
      }
    }
    svc.lastError = null;
    connectToBroker(svc);
    startC30Loop();
    if (!globalThis.__enertrekSweep) {
      globalThis.__enertrekSweep = setInterval(() => void offlineSweep(), SWEEP_INTERVAL_MS);
    }
  })();
  return svc;
}

export function getMqttStatus() {
  const svc = globalThis.__enertrekMqtt;
  if (!svc) return { running: false as const };
  const connected = svc.client?.connected ?? false;
  return {
    running: true as const,
    connected,
    // Connected is not the same as receiving: a broker may accept the login
    // and refuse the subscription.
    subscribed: connected && svc.subscription.filters.length > 0,
    subscriptions: svc.subscription.filters,
    embeddedBrokerPort: svc.brokerPort,
    externalBroker: !!process.env.MQTT_URL,
    startedAt: svc.startedAt,
    messagesIn: svc.messagesIn,
    lastMessageAt: svc.lastMessageAt,
    lastError: svc.subscription.error ?? svc.lastError,
    telemetry: getTelemetryStats(),
  };
}

/** A gateway that was away gets a new attempt from the OTA manager instead. */
const OTA_EXPIRY_S = 60;

// v8/D5: publish an OTA cmd frame (JSON) on the gateway's downlink ota topic.
// The device acks on d2g/<uid>/ota — handled by ota/manager.ts.
export async function publishOtaCmd(gateway: Gateway, frame: Record<string, unknown>): Promise<{ topic: string }> {
  const topic = `g2d/${gateway.uid}/ota`;
  await publishDownlink(topic, JSON.stringify(frame), "OTA frame", OTA_EXPIRY_S);
  return { topic };
}

// ─── On-demand read (C30) ────────────────────────────────────────────────────
/** Read a device now and wait for the result. */
export async function sendReadNow(gateway: Gateway, meterId: number): Promise<{ parts: number; answered: number }> {
  if (gateway.transport !== "transparent") {
    throw new Error("On-demand reads are only available for C30 transparent gateways; G30 pushes JSON at its configured reporting interval.");
  }
  const db = getDb();
  const [meter] = await db.select().from(meters).where(eq(meters.id, meterId)).limit(1);
  if (!meter || meter.gatewayId !== gateway.id) throw new Error("Meter not found on this gateway");
  const requests = await readRequests(meter, "read");
  if (requests.length === 0) throw new Error(`Register map for model ${meter.model} has no readable block`);

  // One row per request, so that the gateway's command list shows how each ended.
  const topic = downlinkTopic(gateway.uid);
  const logged = await db
    .insert(commands)
    .values(
      requests.map((r) => ({
        gatewayId: gateway.id,
        meterId: meter.id,
        kind: "readNow",
        payloadHex: buildReadRequest(r.slave, r.fc as 3 | 4, r.start, r.quantity).toString("hex"),
        topic,
        status: "sent" as const,
        reqSlave: r.slave,
        reqFc: r.fc,
        reqStart: r.start,
        reqQuantity: r.quantity,
      })),
    )
    .$returningId();
  const { ids } = await enqueue(requests.map((r, i) => ({ ...r, commandId: logged[i].id })), { batch: true });
  await pump(gateway.id);
  const rows = await ended(ids);
  const answered = rows.filter((r) => r.status === "done").length;
  if (answered === 0) throw new Error(rows.find((r) => r.error)?.error ?? "no answer from the device");
  return { parts: ids.length, answered };
}
