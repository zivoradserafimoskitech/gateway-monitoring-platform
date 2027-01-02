// MQTT ingestion service.
//
// - If MQTT_URL is set, connects to that broker (the production broker your
//   G30/C30 gateways are pointed at).
// - Otherwise connects to mqtt://127.0.0.1:MQTT_EMBEDDED_PORT (default 1883),
//   served in development by `npx tsx scripts/broker.ts` (aedes).
//
// What arrives goes to uplink.ts.
import { TRPCError } from "@trpc/server";
import mqtt, { type IPublishPacket, type MqttClient } from "mqtt";
import { eq } from "drizzle-orm";
import { getDb } from "../queries/connection";
import { gateways, meters, commands } from "@db/schema";
import type { Gateway } from "@db/schema";
import { downlinkTopic } from "@contracts/topics";
import { fleet } from "../ingest/fleet";
import { buildReadRequest, nothingToRead } from "../modbus";
import { ended, enqueue, pump } from "./c30-bus";
import { readRequests, startC30Loop } from "./c30-loop";
import { publishDownlink, setPublisher } from "./publish";
import { getTelemetryStats } from "../telemetry";
import { handleUplink } from "./uplink";
import { brokerUrls, configuredTopics, NOT_SUBSCRIBED, subscribeUplinks, type SubscriptionState } from "./subscribe";

interface MqttService {
  /** null until the database has answered once — see startMqttService. */
  client: MqttClient | null;
  brokerPort: number | null;
  startedAt: Date;
  messagesIn: number;
  lastMessageAt: Date | null;
  lastError: string | null;
  subscription: SubscriptionState;
  /** Since when messages arrive here without a break; null while they do not. */
  listeningSince: number | null;
}

declare global {
   
  var __enertrekMqtt: MqttService | undefined;
}

async function onMessage(svc: MqttService, topic: string, payload: Buffer, packet: IPublishPacket): Promise<void> {
  // Kept by the broker from some time ago, and sent again to whoever
  // subscribes: it says nothing about now.
  if (packet.retain) return;
  svc.messagesIn++;
  svc.lastMessageAt = new Date();
  try {
    await handleUplink(topic, payload);
  } catch (err) {
    svc.lastError = err instanceof Error ? err.message : String(err);
    console.error(`[mqtt] message handling error on ${topic}:`, svc.lastError);
  }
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

  // v8/D6: a shared subscription gives each message to exactly one replica.
  // It is part of MQTT 5; a broker that speaks only 3.1.1 usually accepts
  // "$share/…" as an ordinary topic, on which nothing ever arrives.
  // MQTT_SHARED_SUB=1 insists on it, 0 does without.
  const sharing = process.env.MQTT_SHARED_SUB;
  const shared = (): boolean => sharing === "1" || (sharing !== "0" && client.options.protocolVersion === 5);
  const topics = configuredTopics(process.env.MQTT_TOPICS);

  let subscribing = false;
  const subscribe = async () => {
    if (subscribing || !client.connected) return;
    subscribing = true;
    try {
      const before = svc.subscription.filters.join(" ");
      svc.subscription = await subscribeUplinks(client, { shared: shared(), topics, prefixes: gatewayPrefixes });
      const now = svc.subscription.filters.join(" ");
      if (now !== before && now) console.log(`[mqtt] subscribed to ${now}`);
      svc.listeningSince = now ? (svc.listeningSince ?? Date.now()) : null;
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
    svc.listeningSince = null;
  });
  client.on("message", (topic, payload, packet) => void onMessage(svc, topic, payload, packet));
  client.on("error", (err) => {
    svc.lastError = err.message;
    console.error("[mqtt] client error:", err.message);
    // A broker without MQTT 5 says so with 1 (3.1.1) or 132 (5).
    const code = (err as { code?: unknown }).code;
    if ((code === 1 || code === 132) && client.options.protocolVersion === 5) {
      console.warn(
        "[mqtt] the broker does not speak MQTT 5 — continuing with 3.1.1: setpoints do not expire on the broker, " +
          "and without shared subscriptions every replica receives every message, so run only one",
      );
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
    listeningSince: null,
  };
  globalThis.__enertrekMqtt = svc;

  void (async () => {
    for (let waitMs = 1000; ; waitMs = Math.min(waitMs * 2, 30_000)) {
      try {
        const { gateways, devices } = await fleet();
        console.log(`[mqtt] ${gateways.size} gateways and ${devices.size} devices are known`);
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
  })();
  return svc;
}

/** See api/alarms/offline.ts. */
export const mqttListeningSince = (): number | null => globalThis.__enertrekMqtt?.listeningSince ?? null;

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
    throw new TRPCError({ code: "BAD_REQUEST", message: "Only devices behind a C30 can be read on demand: a G30 sends at the interval set in it" });
  }
  const db = getDb();
  const [meter] = await db.select().from(meters).where(eq(meters.id, meterId)).limit(1);
  if (!meter || meter.gatewayId !== gateway.id) throw new TRPCError({ code: "NOT_FOUND", message: "Device not found" });
  const requests = await readRequests(meter, "read");
  if (requests.length === 0) throw new TRPCError({ code: "BAD_REQUEST", message: nothingToRead(meter.model) });

  // One row per request, so that the gateway's command list shows how each ended.
  const topic = downlinkTopic(gateway.uid);
  const logged = await db
    .insert(commands)
    .values(
      requests.map((r) => ({
        gatewayId: gateway.id,
        meterId: meter.id,
        orgId: meter.orgId,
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
  if (answered === 0) {
    const why = rows.find((r) => r.error)?.error;
    throw new TRPCError({ code: "UNPROCESSABLE_CONTENT", message: why ? `The device could not be read: ${why}` : "The device did not answer" });
  }
  return { parts: ids.length, answered };
}
