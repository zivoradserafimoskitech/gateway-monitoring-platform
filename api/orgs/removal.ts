// Deleting devices, gateways and sites.
//
// Three steps. What still depends on the thing has to be settled by a person
// first: a connection limit whose grid meter is gone protects nothing. A device
// the platform has set going is brought back to rest, because afterwards nobody
// can. And then everything about it goes, since the schema has no foreign keys:
// whatever is forgotten here stays for good, like an open alarm of a device
// that no longer exists.
import { and, eq, inArray, ne, notInArray, or, sql, type SQL } from "drizzle-orm";
import { alias, type MySqlTable } from "drizzle-orm/mysql-core";
import { TRPCError } from "@trpc/server";
import {
  alarmBreachState,
  alarmNotifications,
  alarmRules,
  alarmSuppressions,
  alarms,
  batteryCapacityEstimates,
  batteryEconomics,
  batteryHealth,
  c30Requests,
  commands,
  commissioningSignoffs,
  curtailmentAssets,
  deviceRegistrations,
  emsDeviceState,
  emsPeakShaving,
  emsPlans,
  emsSchedules,
  gateways,
  gridLimits,
  maintenanceWindows,
  meters,
  otaJobs,
  otaRolloutTargets,
  reportSchedules,
  sites,
  tariffPeriods,
  tariffPrices,
  tariffs,
} from "@db/schema";
import type { Gateway, Meter, Site } from "@db/schema";
import { bringToRest, keepAfterAll, REMOVING } from "../control/stop";
import { getDb } from "../queries/connection";
import { getTelemetryStore } from "../telemetry";

/** Rows removed, by table. */
export type Counts = Record<string, number>;

async function deleteFrom(counts: Counts, name: string, table: MySqlTable, where: SQL | undefined): Promise<void> {
  const [res] = await getDb().delete(table).where(where);
  counts[name] = (counts[name] ?? 0) + res.affectedRows;
}

const quoted = (names: Array<string | null>): string => [...new Set(names)].map((n) => `"${n}"`).join(", ");

const notYet = (reasons: string[]): TRPCError =>
  new TRPCError({
    code: "CONFLICT",
    message: `This cannot be deleted yet: ${reasons.join("; ")}. Change or switch that off first.`,
  });

// ─── Devices ─────────────────────────────────────────────────────────────────

/** Settings of other devices that would stop working, or work blindly. */
async function dependOnDevices(ids: number[]): Promise<string[]> {
  const db = getDb();
  const battery = alias(meters, "battery");
  const [limits, peaks] = await Promise.all([
    db
      .select({ meter: meters.name, site: sites.name })
      .from(gridLimits)
      .innerJoin(meters, eq(meters.id, gridLimits.pccMeterId))
      .leftJoin(sites, eq(sites.id, gridLimits.siteId))
      .where(and(eq(gridLimits.enabled, true), inArray(gridLimits.pccMeterId, ids))),
    db
      .select({ meter: meters.name, battery: battery.name })
      .from(emsPeakShaving)
      .innerJoin(meters, eq(meters.id, emsPeakShaving.sourceMeterId))
      .innerJoin(battery, eq(battery.id, emsPeakShaving.bessMeterId))
      .where(
        and(
          eq(emsPeakShaving.enabled, true),
          inArray(emsPeakShaving.sourceMeterId, ids),
          notInArray(emsPeakShaving.bessMeterId, ids),
        ),
      ),
  ]);
  return [
    ...limits.map((l) => `the connection limit of "${l.site}" is measured by "${l.meter}"`),
    ...peaks.map((p) => `peak shaving with "${p.battery}" follows "${p.meter}"`),
  ];
}

export interface RemovalOptions {
  userId: number | null;
  /** Also when a device did not confirm that it is at rest. */
  force?: boolean;
}

export async function removeDevices(devices: Meter[], { userId, force = false }: RemovalOptions): Promise<void> {
  if (devices.length === 0) return;
  const ids = devices.map((d) => d.id);
  const reasons = await dependOnDevices(ids);
  // Deleting it would lift the stop: the device could come back unlocked.
  const stopped = devices.filter((d) => d.controlLockedAt && d.controlLockReason !== REMOVING);
  if (stopped.length > 0) reasons.push(`${quoted(stopped.map((d) => d.name))} is under an emergency stop`);
  if (reasons.length > 0) throw notYet(reasons);

  const running = await bringToRest(devices, userId);
  if (running.length > 0 && !force) {
    await keepAfterAll(ids);
    throw new TRPCError({
      code: "PRECONDITION_FAILED",
      message: `Not confirmed at rest: ${running.join("; ")}. Once deleted, a device that is still running can no longer be stopped from here.`,
    });
  }
  await forgetDevices(ids);
}

/**
 * Everything stored about these devices. Telemetry goes first and the device
 * itself last: when something fails in between, it is still there to be deleted
 * again. The record of what was written to it stays, unless the whole
 * organisation goes.
 */
export async function forgetDevices(ids: number[], { withCommands = false, counts = {} as Counts } = {}): Promise<Counts> {
  if (ids.length === 0) return counts;
  const db = getDb();
  const { raw, rollups } = await getTelemetryStore().deleteMeterData(ids);
  counts.telemetry = raw;
  counts.telemetryRollups = rollups;
  await forgetAlarms(counts, inArray(alarms.meterId, ids));
  const rules = (await db.select({ id: alarmRules.id }).from(alarmRules).where(inArray(alarmRules.meterId, ids))).map((r) => r.id);
  await deleteFrom(counts, "alarmSuppressions", alarmSuppressions, suppressionsOf("meter", ids));
  if (rules.length > 0) await deleteFrom(counts, "alarmSuppressions", alarmSuppressions, suppressionsOf("rule", rules));
  await deleteFrom(counts, "alarmRules", alarmRules, inArray(alarmRules.meterId, ids));
  await deleteFrom(counts, "alarmBreachState", alarmBreachState, inArray(alarmBreachState.meterId, ids));
  await deleteFrom(counts, "emsSchedules", emsSchedules, inArray(emsSchedules.meterId, ids));
  await deleteFrom(counts, "emsPlans", emsPlans, inArray(emsPlans.meterId, ids));
  await deleteFrom(
    counts,
    "emsPeakShaving",
    emsPeakShaving,
    or(inArray(emsPeakShaving.bessMeterId, ids), inArray(emsPeakShaving.sourceMeterId, ids)),
  );
  await deleteFrom(counts, "gridLimits", gridLimits, inArray(gridLimits.pccMeterId, ids));
  await deleteFrom(counts, "curtailmentAssets", curtailmentAssets, inArray(curtailmentAssets.meterId, ids));
  await deleteFrom(counts, "batteryCapacityEstimates", batteryCapacityEstimates, inArray(batteryCapacityEstimates.meterId, ids));
  await deleteFrom(counts, "batteryHealth", batteryHealth, inArray(batteryHealth.meterId, ids));
  await deleteFrom(counts, "batteryEconomics", batteryEconomics, inArray(batteryEconomics.meterId, ids));
  if (withCommands) await deleteFrom(counts, "commands", commands, inArray(commands.meterId, ids));
  // What is under way on a bus is left to end by itself: the bus is taken.
  await deleteFrom(counts, "c30Requests", c30Requests, and(inArray(c30Requests.meterId, ids), ne(c30Requests.status, "sent")));
  await deleteFrom(counts, "meters", meters, inArray(meters.id, ids));
  await deleteFrom(counts, "emsDeviceState", emsDeviceState, inArray(emsDeviceState.meterId, ids));
  const { clearMeterCache } = await import("../mqtt/handlers");
  clearMeterCache(); // or arriving data goes on being stored under these ids
  return counts;
}

const suppressionsOf = (scope: "meter" | "rule" | "site", ids: number[]): SQL | undefined =>
  and(eq(alarmSuppressions.scope, scope), inArray(alarmSuppressions.refId, ids));

async function forgetAlarms(counts: Counts, which: SQL): Promise<void> {
  const ids = getDb().select({ id: alarms.id }).from(alarms).where(which);
  await deleteFrom(counts, "alarmNotifications", alarmNotifications, inArray(alarmNotifications.alarmId, ids));
  await deleteFrom(counts, "alarms", alarms, which);
}

// ─── Gateways ────────────────────────────────────────────────────────────────

/** Everything stored about these gateways, their devices excepted. */
export async function forgetGateways(
  rows: Array<Pick<Gateway, "id" | "uid">>,
  { withCommands = false, counts = {} as Counts } = {},
): Promise<Counts> {
  if (rows.length === 0) return counts;
  const ids = rows.map((g) => g.id);
  await forgetAlarms(counts, inArray(alarms.gatewayId, ids));
  await deleteFrom(counts, "otaJobs", otaJobs, inArray(otaJobs.gatewayId, ids));
  await deleteFrom(counts, "otaRolloutTargets", otaRolloutTargets, inArray(otaRolloutTargets.gatewayId, ids));
  await deleteFrom(counts, "c30Requests", c30Requests, inArray(c30Requests.gatewayId, ids));
  if (withCommands) await deleteFrom(counts, "commands", commands, inArray(commands.gatewayId, ids));
  // Registered hardware is expected again: it comes back when it reports.
  await getDb()
    .update(deviceRegistrations)
    .set({ gatewayId: null, claimedAt: null })
    .where(inArray(deviceRegistrations.gatewayId, ids));
  await deleteFrom(counts, "gateways", gateways, inArray(gateways.id, ids));
  const { evictGatewayCache } = await import("../mqtt/service");
  for (const g of rows) evictGatewayCache(g.uid);
  return counts;
}

export async function removeGateway(gateway: Gateway, options: RemovalOptions): Promise<{ removedMeters: number }> {
  const devices = await getDb().select().from(meters).where(eq(meters.gatewayId, gateway.id));
  await removeDevices(devices, options);
  await forgetGateways([gateway]);
  return { removedMeters: devices.length };
}

// ─── Sites ───────────────────────────────────────────────────────────────────

/** What would go on working differently, or not at all, without the site. */
async function dependOnSite(site: Site): Promise<string[]> {
  const db = getDb();
  const [limits, rates, scheduled] = await Promise.all([
    db.select({ id: gridLimits.id }).from(gridLimits).where(and(eq(gridLimits.siteId, site.id), eq(gridLimits.enabled, true))),
    db.select({ name: tariffs.name }).from(tariffs).where(and(eq(tariffs.siteId, site.id), eq(tariffs.enabled, true))),
    db
      .select({ name: meters.name })
      .from(emsSchedules)
      .innerJoin(meters, eq(meters.id, emsSchedules.meterId))
      .leftJoin(gateways, eq(gateways.id, meters.gatewayId))
      .where(and(eq(emsSchedules.enabled, true), eq(sql`coalesce(${meters.siteId}, ${gateways.siteId})`, site.id))),
  ]);
  return [
    ...(limits.length > 0 ? ["its connection limit is active"] : []),
    ...(rates.length > 0 ? [`the tariff ${quoted(rates.map((r) => r.name))} is for this site`] : []),
    ...(scheduled.length > 0 ? [`the schedules of ${quoted(scheduled.map((s) => s.name))} run by its clock`] : []),
  ];
}

/** The hardware of a site is kept, without a site. */
export async function removeSite(site: Site): Promise<{ unboundGateways: number; unboundMeters: number }> {
  const reasons = await dependOnSite(site);
  if (reasons.length > 0) throw notYet(reasons);
  const db = getDb();
  const [g] = await db.update(gateways).set({ siteId: null }).where(eq(gateways.siteId, site.id));
  const [m] = await db.update(meters).set({ siteId: null }).where(eq(meters.siteId, site.id));
  await db.update(deviceRegistrations).set({ siteId: null }).where(eq(deviceRegistrations.siteId, site.id));
  await db.update(emsPeakShaving).set({ siteId: null }).where(eq(emsPeakShaving.siteId, site.id));
  // These are about the site, and without one they would mean every site.
  const counts: Counts = {};
  await deleteFrom(counts, "maintenanceWindows", maintenanceWindows, eq(maintenanceWindows.siteId, site.id));
  await deleteFrom(counts, "reportSchedules", reportSchedules, eq(reportSchedules.siteId, site.id));
  await deleteFrom(counts, "alarmSuppressions", alarmSuppressions, suppressionsOf("site", [site.id]));
  await deleteFrom(counts, "commissioningSignoffs", commissioningSignoffs, eq(commissioningSignoffs.siteId, site.id));
  await deleteFrom(counts, "curtailmentAssets", curtailmentAssets, eq(curtailmentAssets.siteId, site.id));
  await deleteFrom(counts, "gridLimits", gridLimits, eq(gridLimits.siteId, site.id));
  await forgetTariffs(counts, eq(tariffs.siteId, site.id));
  await db.delete(sites).where(eq(sites.id, site.id));
  const { evictGatewayCache } = await import("../mqtt/service");
  const { clearMeterCache } = await import("../mqtt/handlers");
  evictGatewayCache();
  clearMeterCache();
  return { unboundGateways: g.affectedRows, unboundMeters: m.affectedRows };
}

/** Tariffs with their periods and prices. */
export async function forgetTariffs(counts: Counts, which: SQL | undefined): Promise<void> {
  const ids = getDb().select({ id: tariffs.id }).from(tariffs).where(which);
  await deleteFrom(counts, "tariffPrices", tariffPrices, inArray(tariffPrices.tariffId, ids));
  await deleteFrom(counts, "tariffPeriods", tariffPeriods, inArray(tariffPeriods.tariffId, ids));
  await deleteFrom(counts, "tariffs", tariffs, which);
}
