// v7/C9: observability — Prometheus /metrics endpoint, request-id logging
// middleware, and a platform watchdog that raises (and auto-resolves) alarms
// when ingestion itself is unhealthy (MQTT disconnected, poller stalled).
// Watchdog alarms flow through the normal C2 notification path.
import { eq, gte, lt, sql, type SQL } from "drizzle-orm";
import { getDb } from "../queries/connection";
import { alarms, replicaHeartbeats } from "@db/schema";
import { getTelemetryStats } from "../telemetry";
import { getMqttStatus } from "../mqtt/service";
import { getPollerStatus } from "../poller/service";
import { closeAlarms, openAlarm } from "../alarms/system";
import { HEARTBEAT_FRESH_MS, HOLDER_ID } from "./leader";
import { loopStates } from "./loops";

const bootAt = Date.now();
const http = { total: 0, errors: 0, byPath: new Map<string, number>() };

/** Does the metadata database answer? Never throws, never waits long. */
export async function databaseAnswers(timeoutMs = 3000): Promise<boolean> {
  let timer: NodeJS.Timeout | undefined;
  try {
    await Promise.race([
      getDb().execute(sql`SELECT 1`),
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error(`no answer in ${timeoutMs} ms`)), timeoutMs);
      }),
    ]);
    return true;
  } catch (err) {
    // Audit P1-6: driver messages can name hosts and users, and the callers of
    // this answer unauthenticated requests — details go to the log only.
    console.error("[db] check failed:", err instanceof Error ? err.message : err);
    return false;
  } finally {
    clearTimeout(timer);
  }
}

// ─── Wave 4 / C30 counters (hand-rolled, labeled) ───────────────────────────
// c30_frames_undecodable_total{reason}: C30 frames dropped because they could
// not be attributed to a known read block ("drop over guess" — T1).
// telemetry_values_rejected_total{key}: decoded values dropped by RegisterDef
// min/max plausibility bounds (T3). `decoded` is tracked alongside so the UI
// can show a rejection RATE; it is not exported as its own metric.
export type C30UndecodableReason = "ambiguous" | "no_match" | "span_too_wide";
const c30Undecodable = new Map<string, number>();
const telemetryRejected = new Map<string, number>();
const telemetryDecoded = new Map<string, number>();

export function c30FrameUndecodable(reason: C30UndecodableReason): void {
  c30Undecodable.set(reason, (c30Undecodable.get(reason) ?? 0) + 1);
}

export function telemetryValueRejected(key: string): void {
  telemetryRejected.set(key, (telemetryRejected.get(key) ?? 0) + 1);
}

export function telemetryValueDecoded(key: string): void {
  telemetryDecoded.set(key, (telemetryDecoded.get(key) ?? 0) + 1);
}

// Test/inspection accessors (the /metrics text is the production surface).
export function getC30UndecodableCounts(): Record<string, number> {
  return Object.fromEntries(c30Undecodable);
}

export function getTelemetryRejectionStats(): Record<string, { rejected: number; decoded: number }> {
  const out: Record<string, { rejected: number; decoded: number }> = {};
  for (const [k, v] of telemetryRejected) out[k] = { rejected: v, decoded: telemetryDecoded.get(k) ?? 0 };
  for (const [k, v] of telemetryDecoded) out[k] ??= { rejected: 0, decoded: v };
  return out;
}

const MAX_PATH_LABELS = 500;

/**
 * The path as it may appear in a metric label or a log line.
 *
 * Raw paths made two problems: every id and every tRPC batch combination
 * became its own time series, kept in memory for the life of the process, and
 * /api/exports/<token> put a working download credential into both the log and
 * the unauthenticated /metrics page. (Links to invitations carry theirs behind
 * a #, which browsers do not send; the older ones had it in the path.)
 */
export function safePath(path: string): string {
  return path
    .split("?")[0]
    .replace(/^(\/api\/exports\/|\/invite\/).+$/, "$1:token")
    .replace(/\/\d+(?=\/|$)/g, "/:id");
}

function pathLabels(method: string, path: string, status: number): string[] {
  if (status === 404) return [`${method} (not found)`];
  const p = safePath(path);
  const batch = /^\/api\/trpc\/(.+)$/.exec(p);
  if (!batch) return [`${method} ${p}`];
  // One request can carry many procedure calls; each counts for itself.
  return [...new Set(batch[1].split(","))]
    .filter((name) => /^[A-Za-z]+(\.[A-Za-z0-9]+)+$/.test(name))
    .map((name) => `${method} /api/trpc/${name}`);
}

export function httpRequestDone(method: string, rawPath: string, status: number, ms: number, reqId: string): void {
  http.total++;
  if (status >= 500) http.errors++;
  for (const label of pathLabels(method, rawPath, status)) {
    const key = http.byPath.has(label) || http.byPath.size < MAX_PATH_LABELS ? label : `${method} (other)`;
    http.byPath.set(key, (http.byPath.get(key) ?? 0) + 1);
  }
  const path = safePath(rawPath);
  if (status >= 500 || ms > 2000) {
    console.warn(`[http] ${reqId} ${method} ${path} ${status} ${ms}ms`);
  } else {
    console.log(`[http] ${reqId} ${method} ${path} ${status} ${ms}ms`);
  }
}

const esc = (s: string) => s.replace(/\\/g, "\\\\").replace(/"/g, '\\"');

interface InventoryCounts {
  /** To people and to other systems: not sent yet, and given up within a day. */
  messages: { waiting: number; failed: number };
  events: { waiting: number; failed: number };
  activeAlarms: number;
  gatewaysOnline: number;
  gatewaysOffline: number;
  meters: number;
}

async function inventoryCounts(): Promise<InventoryCounts | null> {
  // The scrape matters most while the database is down, and used to fail with
  // it: the page then holds everything the process itself knows, plus db_up 0.
  if (!(await databaseAnswers())) return null;
  try {
    const db = getDb();
    const one = async <T>(q: ReturnType<typeof sql>): Promise<T | undefined> =>
      ((await db.execute(q)) as unknown as [T[]])[0][0];
    const alarmRow = await one<{ n: number }>(sql`select count(*) as n from alarms where status = 'active'`);
    const gwRow = await one<{ online: number | null; offline: number | null }>(
      sql`select sum(status = 'online') as online, sum(status != 'online') as offline from gateways`,
    );
    const meterRow = await one<{ n: number }>(sql`select count(*) as n from meters`);
    const queue = async (table: SQL, givenUp: string): Promise<{ waiting: number; failed: number }> => {
      const row = await one<{ waiting: number | null; failed: number | null }>(
        sql`select sum(status = 'pending') as waiting, sum(status = ${givenUp}) as failed from ${table}
            where status = 'pending' or (status = ${givenUp} and created_at > now() - interval 1 day)`,
      );
      return { waiting: Number(row?.waiting ?? 0), failed: Number(row?.failed ?? 0) };
    };
    return {
      messages: await queue(sql`alarm_notifications`, "failed"),
      events: await queue(sql`webhook_deliveries`, "dead"),
      activeAlarms: Number(alarmRow?.n ?? 0),
      gatewaysOnline: Number(gwRow?.online ?? 0),
      gatewaysOffline: Number(gwRow?.offline ?? 0),
      meters: Number(meterRow?.n ?? 0),
    };
  } catch (err) {
    console.error("[metrics] inventory query failed:", err instanceof Error ? err.message : err);
    return null;
  }
}

export async function metricsText(): Promise<string> {
  const tel = getTelemetryStats();
  const mqtt = getMqttStatus();
  const poller = getPollerStatus();
  const inventory = await inventoryCounts();
  const pollerPolls = poller.devices.reduce((n, d) => n + d.polls, 0);
  const pollerFailures = poller.devices.reduce((n, d) => n + d.failures, 0);
  const lastOkAges = poller.devices
    .filter((d) => d.lastOkAt)
    .map((d) => Math.floor((Date.now() - new Date(d.lastOkAt as unknown as string).getTime()) / 1000));

  const lines: string[] = [
    "# HELP enertrek_uptime_seconds Process uptime in seconds",
    "# TYPE enertrek_uptime_seconds gauge",
    `enertrek_uptime_seconds ${Math.floor(process.uptime())}`,
    "# HELP enertrek_mqtt_connected MQTT client connection state (1=connected)",
    "# TYPE enertrek_mqtt_connected gauge",
    `enertrek_mqtt_connected ${mqtt.running && mqtt.connected ? 1 : 0}`,
    "# HELP enertrek_mqtt_subscribed Whether the broker accepted a telemetry subscription (0 = connected but receiving nothing)",
    "# TYPE enertrek_mqtt_subscribed gauge",
    `enertrek_mqtt_subscribed ${mqtt.running && mqtt.subscribed ? 1 : 0}`,
    "# HELP enertrek_db_up Whether the metadata database answers",
    "# TYPE enertrek_db_up gauge",
    `enertrek_db_up ${inventory ? 1 : 0}`,
    // v8/D6: broker topology — 1 when MQTT_URL points at an external broker (HA
    // mode, shared subscription), 0 for the local embedded-dev broker.
    "# HELP enertrek_mqtt_external_broker MQTT broker topology (1=external via MQTT_URL, 0=local embedded-dev)",
    "# TYPE enertrek_mqtt_external_broker gauge",
    `enertrek_mqtt_external_broker ${process.env.MQTT_URL ? 1 : 0}`,
    "# HELP enertrek_mqtt_messages_in_total MQTT telemetry messages received",
    "# TYPE enertrek_mqtt_messages_in_total counter",
    `enertrek_mqtt_messages_in_total ${mqtt.running ? (mqtt.messagesIn ?? 0) : 0}`,
    "# HELP enertrek_telemetry_rows_written_total Telemetry rows persisted",
    "# TYPE enertrek_telemetry_rows_written_total counter",
    `enertrek_telemetry_rows_written_total ${tel.rowsWritten}`,
    "# HELP enertrek_telemetry_rows_failed_total Telemetry rows the database refuses (kept in refused.jsonl)",
    "# TYPE enertrek_telemetry_rows_failed_total counter",
    `enertrek_telemetry_rows_failed_total ${tel.refused}`,
    "# HELP enertrek_telemetry_rows_dropped_total Telemetry rows given up because there was no room for them any more",
    "# TYPE enertrek_telemetry_rows_dropped_total counter",
    `enertrek_telemetry_rows_dropped_total ${tel.dropped}`,
    "# HELP enertrek_telemetry_queue_length In-memory ingestion queue length",
    "# TYPE enertrek_telemetry_queue_length gauge",
    `enertrek_telemetry_queue_length ${tel.queueLength}`,
    "# HELP enertrek_telemetry_wal_bytes Telemetry in files, waiting to be written",
    "# TYPE enertrek_telemetry_wal_bytes gauge",
    `enertrek_telemetry_wal_bytes ${tel.onDiskBytes}`,
    "# HELP enertrek_telemetry_stuck_seconds For how long nothing could be written (0 = it can)",
    "# TYPE enertrek_telemetry_stuck_seconds gauge",
    `enertrek_telemetry_stuck_seconds ${tel.stuckSince === null ? 0 : Math.round((Date.now() - tel.stuckSince) / 1000)}`,
    "# HELP enertrek_telemetry_retries_total Batch write retries",
    "# TYPE enertrek_telemetry_retries_total counter",
    `enertrek_telemetry_retries_total ${tel.retries}`,
    "# HELP enertrek_poller_devices Modbus TCP devices being polled",
    "# TYPE enertrek_poller_devices gauge",
    `enertrek_poller_devices ${poller.devices.length}`,
    "# HELP enertrek_poller_polls_total Successful Modbus polls",
    "# TYPE enertrek_poller_polls_total counter",
    `enertrek_poller_polls_total ${pollerPolls}`,
    "# HELP enertrek_poller_failures_total Failed Modbus polls",
    "# TYPE enertrek_poller_failures_total counter",
    `enertrek_poller_failures_total ${pollerFailures}`,
    "# HELP enertrek_poller_last_success_age_seconds Age of the newest successful poll (missing when none)",
    "# TYPE enertrek_poller_last_success_age_seconds gauge",
  ];
  if (lastOkAges.length > 0) lines.push(`enertrek_poller_last_success_age_seconds ${Math.min(...lastOkAges)}`);
  if (inventory) {
    lines.push(
      "# HELP enertrek_alarms_active Currently active alarms",
      "# TYPE enertrek_alarms_active gauge",
      `enertrek_alarms_active ${inventory.activeAlarms}`,
      "# HELP enertrek_gateways Gateways by liveness",
      "# TYPE enertrek_gateways gauge",
      `enertrek_gateways{state="online"} ${inventory.gatewaysOnline}`,
      `enertrek_gateways{state="offline"} ${inventory.gatewaysOffline}`,
      "# HELP enertrek_meters_total Registered meters/devices",
      "# TYPE enertrek_meters_total gauge",
      `enertrek_meters_total ${inventory.meters}`,
      "# HELP enertrek_outbox_waiting Messages about alarms and webhook events that have not been delivered yet",
      "# TYPE enertrek_outbox_waiting gauge",
      `enertrek_outbox_waiting{queue="alarm-messages"} ${inventory.messages.waiting}`,
      `enertrek_outbox_waiting{queue="webhooks"} ${inventory.events.waiting}`,
      "# HELP enertrek_outbox_failed_last_day Those given up of the last 24 hours",
      "# TYPE enertrek_outbox_failed_last_day gauge",
      `enertrek_outbox_failed_last_day{queue="alarm-messages"} ${inventory.messages.failed}`,
      `enertrek_outbox_failed_last_day{queue="webhooks"} ${inventory.events.failed}`,
    );
  }
  lines.push(
    "# HELP enertrek_loop_started Background loops that started on this replica (0 = failed, being retried)",
    "# TYPE enertrek_loop_started gauge",
    ...loopStates().map((l) => `enertrek_loop_started{loop="${esc(l.name)}"} ${l.started ? 1 : 0}`),
    "# HELP enertrek_http_requests_total API requests handled",
    "# TYPE enertrek_http_requests_total counter",
    `enertrek_http_requests_total ${http.total}`,
    "# HELP enertrek_http_request_errors_total API 5xx responses",
    "# TYPE enertrek_http_request_errors_total counter",
    `enertrek_http_request_errors_total ${http.errors}`,
    "# HELP c30_frames_undecodable_total C30 transparent frames dropped: no block could be attributed (drop over guess)",
    "# TYPE c30_frames_undecodable_total counter",
    "# HELP telemetry_values_rejected_total Decoded register values dropped by profile min/max plausibility bounds",
    "# TYPE telemetry_values_rejected_total counter",
  );
  for (const [k, v] of http.byPath) {
    lines.push(`enertrek_http_requests_by_path{path="${esc(k)}"} ${v}`);
  }
  for (const reason of ["ambiguous", "no_match", "span_too_wide"] as const) {
    const v = c30Undecodable.get(reason);
    if (v !== undefined) lines.push(`c30_frames_undecodable_total{reason="${reason}"} ${v}`);
  }
  for (const [k, v] of telemetryRejected) {
    lines.push(`telemetry_values_rejected_total{key="${esc(k)}"} ${v}`);
  }
  return lines.join("\n") + "\n";
}

// ─── Platform watchdog ───────────────────────────────────────────────────────
const WATCHDOG_MS = 60_000;
const STARTUP_GRACE_MS = 2 * 60_000;
const POLLER_STALL_MS = 5 * 60_000;
const STORAGE_STUCK_MS = 2 * 60_000;

const WATCHDOG_METRICS = {
  mqtt: "platformWatchdogMqtt",
  poller: "platformWatchdogPoller",
  storage: "platformWatchdogStorage",
  loops: "platformWatchdogLoops",
} as const;
type Component = keyof typeof WATCHDOG_METRICS;

export interface Heartbeat {
  component: string;
  ok: boolean;
  detail: string | null;
}

/**
 * Is a component down for the INSTALLATION? Only when every replica that
 * reported it says so. Ingestion is shared, so one healthy replica carries it;
 * and a component nobody reports (no polled devices) is not a failure. What a
 * replica cannot store nobody stores for it: there, one is enough.
 */
export function componentDown(beats: Heartbeat[], component: string): Heartbeat | null {
  const mine = beats.filter((b) => b.component === component);
  const failing = mine.filter((b) => !b.ok);
  return failing.length > 0 && (component === "storage" || failing.length === mine.length) ? failing[0] : null;
}

const DEAF = {
  stopped: "it receives nothing from the devices, because the MQTT client is not running",
  disconnected: "it receives nothing from the devices, because there is no connection to the MQTT broker",
  refused: "it receives nothing from the devices, because the MQTT broker refuses the subscription",
};

/** What this replica knows about itself. A component it does not run is absent. */
function ownBeats(): Heartbeat[] {
  const mqtt = getMqttStatus();
  const receiving = mqtt.running && mqtt.subscribed;
  const deaf = !mqtt.running ? DEAF.stopped : !mqtt.connected ? DEAF.disconnected : DEAF.refused;
  const beats: Heartbeat[] = [
    {
      component: "mqtt",
      ok: receiving,
      detail: receiving ? null : mqtt.running && mqtt.lastError ? `${deaf} (${mqtt.lastError})` : deaf,
    },
  ];
  const { stuckSince } = getTelemetryStats();
  const stuck = stuckSince !== null && Date.now() - stuckSince > STORAGE_STUCK_MS;
  beats.push({
    component: "storage",
    ok: !stuck,
    detail: stuck ? "measurements cannot be written to their database, and are kept in files until they can" : null,
  });
  const failed = loopStates().filter((l) => !l.started);
  beats.push({
    component: "loops",
    ok: failed.length === 0,
    detail: failed.length > 0 ? `background work did not start: ${failed.map((l) => l.name).join(", ")}` : null,
  });
  // Poller: devices configured but no successful poll in 5 minutes (and the
  // poller has actually tried — don't fire on a freshly added device). Only
  // the replica holding the poller lease has devices to report.
  const { devices } = getPollerStatus();
  const attempts = devices.reduce((n, d) => n + d.polls + d.failures, 0);
  if (attempts > 0) {
    const newestOk = Math.max(0, ...devices.map((d) => (d.lastOkAt ? new Date(d.lastOkAt).getTime() : 0)));
    const stalled = Date.now() - Math.max(newestOk, bootAt) > POLLER_STALL_MS;
    beats.push({
      component: "poller",
      ok: !stalled,
      detail: stalled ? `none of the ${devices.length} directly connected devices has answered in the last 5 minutes` : null,
    });
  }
  return beats;
}

async function setWatchdogCondition(metric: string, down: Heartbeat | null): Promise<void> {
  if (down) await openAlarm({ metric, severity: "critical", message: `Platform: ${down.detail}` });
  else await closeAlarms(eq(alarms.metric, metric));
}

// Exported for the C9 probe (scripts/probe-v7-observability.ts).
export async function watchdogTick(): Promise<void> {
  if (Date.now() - bootAt < STARTUP_GRACE_MS) return;
  const db = getDb();
  const now = new Date();
  for (const b of ownBeats()) {
    const row = { ok: b.ok, detail: b.detail?.slice(0, 500) ?? null, updatedAt: now };
    await db
      .insert(replicaHeartbeats)
      .values({ holder: HOLDER_ID, component: b.component, ...row })
      .onDuplicateKeyUpdate({ set: row });
  }
  await db.delete(replicaHeartbeats).where(lt(replicaHeartbeats.updatedAt, new Date(now.getTime() - 10 * HEARTBEAT_FRESH_MS)));
  const beats = await db
    .select({ component: replicaHeartbeats.component, ok: replicaHeartbeats.ok, detail: replicaHeartbeats.detail })
    .from(replicaHeartbeats)
    .where(gte(replicaHeartbeats.updatedAt, new Date(now.getTime() - HEARTBEAT_FRESH_MS)));
  for (const component of Object.keys(WATCHDOG_METRICS) as Component[]) {
    await setWatchdogCondition(WATCHDOG_METRICS[component], componentDown(beats, component));
  }
}

let watchdogTimer: NodeJS.Timeout | null = null;
export function startWatchdogLoop(): void {
  if (watchdogTimer) return;
  watchdogTimer = setInterval(() => {
    watchdogTick().catch((err) => console.error("[watchdog] tick failed:", err instanceof Error ? err.message : err));
  }, WATCHDOG_MS);
  watchdogTimer.unref?.();
}
