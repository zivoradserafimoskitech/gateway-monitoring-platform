// Devices and gateways that stopped reporting.
//
// Silence only means something while the platform is listening. After a restart,
// a lost broker or a change of the replica that polls, every device looks as if
// it had stopped, and people used to be told so about each of them. So the time
// a device has been silent is counted from when this replica could hear it.
//
// Behind a gateway that has gone silent nothing is known about the devices.
// People are told about the gateway, once, and about a device only when its
// gateway goes on reporting without it.
import { deviceOfflineText, gatewayOfflineText } from "@contracts/alarm-texts";
import { and, count, eq, exists, inArray, isNotNull, lt, max, not, or, sql } from "drizzle-orm";
import { alarms, gateways, meters } from "@db/schema";
import { getDb } from "../queries/connection";
import { guarded } from "../lib/error-reporting";
import { maintenanceAt } from "./quiet";
import { closeAlarms, openAlarm } from "./system";

export const MIN_OFFLINE_AFTER_MS = 120_000;
export const OFFLINE_INTERVAL_FACTOR = 2.5;
const SWEEP_INTERVAL_MS = 30_000;
const CHUNK = 500;

/**
 * A device is offline after 2.5× its poll interval without a sighting, and
 * never before 2 min: at 60 s interval → 150 s; at 3600 s → 2.5 h.
 */
export function offlineThresholdMs(pollIntervalSec?: number | null): number {
  const intervalMs = Math.max(5, pollIntervalSec ?? 60) * 1000;
  return Math.max(MIN_OFFLINE_AFTER_MS, Math.round(intervalMs * OFFLINE_INTERVAL_FACTOR));
}

/** Since when this replica hears devices, by the transport of their gateway.
 *  null = it does not, and has no say about them. */
export interface Listening {
  json: number | null;
  transparent: number | null;
  tcp: number | null;
}
type Transport = keyof Listening;

const ms = (d: Date | null): number => d?.getTime() ?? 0;

/** When the database did not answer the last time, or took very long. Who has
 *  reported meanwhile could not be written down and looks silent in it: the
 *  time is counted from here on. */
let awayAt = 0;
const SLOW_MS = 10_000;

export async function offlineSweep(listening: Listening, now = Date.now()): Promise<void> {
  const since = (at: number | null): number | null => (at === null ? null : Math.max(at, awayAt));
  const began = Date.now();
  let failed = true;
  try {
    await lookForSilent({ json: since(listening.json), transparent: since(listening.transparent), tcp: since(listening.tcp) }, now);
    failed = false;
  } finally {
    if (failed || Date.now() - began > SLOW_MS) awayAt = Date.now();
  }
}

async function lookForSilent(listening: Listening, now: number): Promise<void> {
  const db = getDb();
  const heard = (Object.keys(listening) as Transport[]).filter((t) => listening[t] !== null);
  const heardFrom = (transport: string, lastSeen: Date | null): number => Math.max(ms(lastSeen), listening[transport as Transport] ?? now);
  const heardGateways = heard.filter((t) => t !== "tcp"); // the row behind direct devices is no gateway
  const cutoff = new Date(now - MIN_OFFLINE_AFTER_MS);

  // What reports again. First, as the devices of a gateway that has returned
  // are given their time from here on.
  await closeAlarms(and(eq(alarms.metric, "meterOffline"), eq(meters.status, "online")));
  await closeAlarms(and(eq(alarms.metric, "gatewayOffline"), eq(gateways.status, "online")));
  if (heard.length === 0) return;

  // An alarm for this very silence, whatever became of it since: one that a
  // person has closed does not come back every half a minute.
  const deviceReported = exists(
    db
      .select({ one: sql`1` })
      .from(alarms)
      .where(and(eq(alarms.meterId, meters.id), eq(alarms.metric, "meterOffline"), sql`${alarms.triggeredAt} >= ${meters.lastSeenAt}`)),
  );
  const gatewayReported = exists(
    db
      .select({ one: sql`1` })
      .from(alarms)
      .where(and(eq(alarms.gatewayId, gateways.id), eq(alarms.metric, "gatewayOffline"), sql`${alarms.triggeredAt} >= ${gateways.lastSeenAt}`)),
  );

  // A gateway is heard whenever one of its devices reports: as often as the
  // quickest of those that are not known to be silent themselves.
  const quietGateways = await db
    .select({
      id: gateways.id,
      transport: gateways.transport,
      lastSeenAt: gateways.lastSeenAt,
      quickest: sql<number | null>`min(case when ${meters.lastSeenAt} is not null and ${not(deviceReported)} then ${meters.pollIntervalSec} end)`,
      slowest: max(meters.pollIntervalSec),
    })
    .from(gateways)
    .leftJoin(meters, eq(meters.gatewayId, gateways.id))
    .where(and(eq(gateways.status, "online"), inArray(gateways.transport, heardGateways), lt(gateways.lastSeenAt, cutoff)))
    .groupBy(gateways.id, gateways.transport, gateways.lastSeenAt);
  const silentGateways = quietGateways
    .filter((g) => now - heardFrom(g.transport, g.lastSeenAt) > offlineThresholdMs(g.quickest === null ? g.slowest : Number(g.quickest)))
    .map((g) => g.id);
  for (let i = 0; i < silentGateways.length; i += CHUNK) {
    await db
      .update(gateways)
      .set({ status: "offline" })
      .where(and(inArray(gateways.id, silentGateways.slice(i, i + CHUNK)), lt(gateways.lastSeenAt, cutoff)));
  }

  const quietMeters = await db
    .select({ id: meters.id, transport: gateways.transport, lastSeenAt: meters.lastSeenAt, pollIntervalSec: meters.pollIntervalSec })
    .from(meters)
    .innerJoin(gateways, eq(gateways.id, meters.gatewayId))
    .where(and(eq(meters.status, "online"), inArray(gateways.transport, heard), lt(meters.lastSeenAt, cutoff)));
  const silentMeters = quietMeters
    .filter((m) => now - heardFrom(m.transport, m.lastSeenAt) > offlineThresholdMs(m.pollIntervalSec))
    .map((m) => m.id);
  for (let i = 0; i < silentMeters.length; i += CHUNK) {
    await db
      .update(meters)
      .set({ status: "offline" })
      .where(and(inArray(meters.id, silentMeters.slice(i, i + CHUNK)), lt(meters.lastSeenAt, cutoff)));
  }

  const lostGateways = await db
    .select({ id: gateways.id, uid: gateways.uid, name: gateways.name, orgId: gateways.orgId, siteId: gateways.siteId, devices: count(meters.id) })
    .from(gateways)
    .leftJoin(meters, eq(meters.gatewayId, gateways.id))
    .where(and(eq(gateways.status, "offline"), inArray(gateways.transport, heardGateways), isNotNull(gateways.lastSeenAt), not(gatewayReported)))
    .groupBy(gateways.id, gateways.uid, gateways.name, gateways.orgId, gateways.siteId);
  for (const { devices, ...g } of lostGateways) {
    // Switched off for planned work. If it is not back by the end of it, the
    // next look finds it again.
    if (await maintenanceAt(g, now)) continue;
    await openAlarm({
      gatewayId: g.id,
      metric: "gatewayOffline",
      severity: "critical",
      message: gatewayOfflineText(g.name, g.uid, devices),
    });
  }

  const lostMeters = await db
    .select({
      id: meters.id,
      name: meters.name,
      orgId: meters.orgId,
      siteId: sql<number | null>`coalesce(${meters.siteId}, ${gateways.siteId})`,
      gatewayId: meters.gatewayId,
      transport: gateways.transport,
      lastSeenAt: meters.lastSeenAt,
      pollIntervalSec: meters.pollIntervalSec,
      gatewaySeenAt: gateways.lastSeenAt,
      // After its gateway returned, a device has its usual time to report.
      gatewayBackAt: sql`(select max(${alarms.resolvedAt}) from ${alarms} where ${alarms.gatewayId} = ${gateways.id} and ${alarms.metric} = 'gatewayOffline')`.mapWith(alarms.resolvedAt),
    })
    .from(meters)
    .innerJoin(gateways, eq(gateways.id, meters.gatewayId))
    .where(
      and(
        eq(meters.status, "offline"),
        isNotNull(meters.lastSeenAt),
        inArray(gateways.transport, heard),
        or(eq(gateways.transport, "tcp"), eq(gateways.status, "online")),
        not(deviceReported),
      ),
    );
  for (const m of lostMeters) {
    const from = Math.max(heardFrom(m.transport, m.lastSeenAt), ms(m.gatewayBackAt));
    const until = m.transport === "tcp" ? now : ms(m.gatewaySeenAt);
    if (until - from <= offlineThresholdMs(m.pollIntervalSec)) continue;
    if (await maintenanceAt(m, now)) continue;
    await openAlarm({
      meterId: m.id,
      gatewayId: m.gatewayId,
      metric: "meterOffline",
      severity: "warning",
      message: deviceOfflineText(m.name),
    });
  }
}

let timer: NodeJS.Timeout | null = null;

/** Every replica judges what it hears itself; the database keeps an alarm from
 *  being raised twice. */
export function startOfflineLoop(): void {
  if (timer) return;
  const sweep = guarded("offline-sweep", async () => {
    // Imported here, as all three of them lead back to the alarms.
    const [{ mqttListeningSince }, { busPolledSince }, { pollingSince }] = await Promise.all([
      import("../mqtt/service"),
      import("../mqtt/c30-loop"),
      import("../poller/service"),
    ]);
    const mqtt = mqttListeningSince();
    const bus = busPolledSince();
    await offlineSweep({ json: mqtt, transparent: mqtt === null || bus === null ? null : Math.max(mqtt, bus), tcp: pollingSince() });
  });
  timer = setInterval(() => void sweep(), SWEEP_INTERVAL_MS);
  timer.unref();
}
