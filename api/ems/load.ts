// Everything the energy controller needs to know for one round, read at once:
// the settings, who the devices are, what they were told, what they measure.
import { and, asc, eq, inArray, sql } from "drizzle-orm";
import {
  batteryEconomics,
  curtailmentAssets,
  deviceProfiles,
  emsPeakShaving,
  emsSchedules,
  gateways,
  gridLimits,
  meters,
  sites,
} from "@db/schema";
import type { BatteryEconomics, EmsDeviceState, EmsPeakShaving, EmsSchedule, GridLimitRow, Meter } from "@db/schema";
import type { ControllableMap } from "../control/encode";
import { getDb } from "../queries/connection";
import { getTelemetryStore } from "../telemetry";
import type { Readings } from "../telemetry/types";
import { loadStates } from "./state";

export interface ActivePlan {
  id: number;
  source: string;
  setpoints: Array<{ ts: string; kw: number }>;
  minSoc: number | null;
  maxSoc: number | null;
}

export interface Profile {
  controllable: ControllableMap;
  watchdog: unknown;
  /** Is the sign of its batteryPowerKw known? (It is stored + = discharge.) */
  signKnown: boolean;
}

export interface Snapshot {
  now: number;
  peaks: EmsPeakShaving[];
  /** Lowest id first: of several due at once, the first wins. */
  schedules: EmsSchedule[];
  plans: Map<number, ActivePlan>;
  grids: GridLimitRow[];
  assets: Array<typeof curtailmentAssets.$inferSelect>;
  economics: Map<number, BatteryEconomics>;
  states: EmsDeviceState[];
  meters: Map<number, Meter>;
  profiles: Map<string, Profile>;
  /** Site of a device: its own, or its gateway's. */
  siteOf: Map<number, number | null>;
  timezones: Map<number, string>;
  readings: Map<number, Readings>;
}

const byId = <T, K>(rows: T[], key: (r: T) => K): Map<K, T> => new Map(rows.map((r) => [key(r), r]));

/** Plans whose window includes now. Of several for one device, the newest. */
async function activePlans(now: Date): Promise<Map<number, ActivePlan>> {
  const db = getDb();
  await db.execute(sql`update ems_plans set status = 'expired' where status = 'active' and valid_to < ${now} limit 500`);
  const [rows] = (await db.execute(sql`
    select id, meter_id as meterId, source, setpoints, min_soc as minSoc, max_soc as maxSoc
    from ems_plans
    where status = 'active' and valid_from <= ${now} and valid_to >= ${now}
    order by meter_id, created_at desc, id desc`)) as unknown as [Array<Record<string, unknown>>];
  const plans = new Map<number, ActivePlan>();
  for (const r of rows) {
    const meterId = Number(r.meterId);
    if (plans.has(meterId)) continue;
    plans.set(meterId, {
      id: Number(r.id),
      source: String(r.source),
      setpoints: (typeof r.setpoints === "string" ? JSON.parse(r.setpoints) : r.setpoints) as ActivePlan["setpoints"],
      minSoc: r.minSoc === null ? null : Number(r.minSoc),
      maxSoc: r.maxSoc === null ? null : Number(r.maxSoc),
    });
  }
  return plans;
}

export async function loadSnapshot(now: number): Promise<Snapshot> {
  const db = getDb();
  const [peaks, schedules, plans, grids, assets, states] = await Promise.all([
    db.select().from(emsPeakShaving).where(eq(emsPeakShaving.enabled, true)),
    db.select().from(emsSchedules).where(eq(emsSchedules.enabled, true)).orderBy(asc(emsSchedules.id)),
    activePlans(new Date(now)),
    db.select().from(gridLimits).where(eq(gridLimits.enabled, true)),
    db.select().from(curtailmentAssets).where(eq(curtailmentAssets.enabled, true)),
    loadStates(),
  ]);
  const batteries = [...peaks.map((p) => p.bessMeterId), ...schedules.map((s) => s.meterId), ...plans.keys()];
  const ids = [
    ...new Set([
      ...batteries,
      ...states.map((s) => s.meterId),
      ...peaks.map((p) => p.sourceMeterId),
      ...grids.map((g) => g.pccMeterId),
      ...assets.map((a) => a.meterId),
    ]),
  ];
  const snapshot: Snapshot = {
    now,
    peaks,
    schedules,
    plans,
    grids,
    assets,
    states,
    economics: new Map(),
    meters: new Map(),
    profiles: new Map(),
    siteOf: new Map(),
    timezones: new Map(),
    readings: new Map(),
  };
  if (ids.length === 0) return snapshot;

  const [rows, economics, readings] = await Promise.all([
    db
      .select({ meter: meters, gatewaySite: gateways.siteId })
      .from(meters)
      .leftJoin(gateways, eq(meters.gatewayId, gateways.id))
      .where(inArray(meters.id, ids)),
    db.select().from(batteryEconomics).where(inArray(batteryEconomics.meterId, ids)),
    getTelemetryStore().recentForControl(ids),
  ]);
  snapshot.meters = byId(rows.map((r) => r.meter), (m) => m.id);
  snapshot.siteOf = new Map(rows.map((r) => [r.meter.id, r.meter.siteId ?? r.gatewaySite]));
  snapshot.economics = byId(economics, (e) => e.meterId);
  snapshot.readings = readings;

  const models = [...new Set(rows.map((r) => r.meter.model))];
  const siteIds = [...new Set([...snapshot.siteOf.values()].filter((s): s is number => s !== null))];
  const [profiles, zones] = await Promise.all([
    models.length === 0
      ? []
      : db
          .select({
            model: deviceProfiles.model,
            controllable: deviceProfiles.controllable,
            watchdog: deviceProfiles.watchdog,
            dischargePositive: deviceProfiles.dischargePositive,
          })
          .from(deviceProfiles)
          .where(inArray(deviceProfiles.model, models)),
    siteIds.length === 0
      ? []
      : db.select({ id: sites.id, timezone: sites.timezone }).from(sites).where(and(inArray(sites.id, siteIds))),
  ]);
  snapshot.profiles = new Map(
    profiles.map((p) => [
      p.model,
      { controllable: (p.controllable ?? {}) as ControllableMap, watchdog: p.watchdog, signKnown: p.dischargePositive !== null },
    ]),
  );
  snapshot.timezones = new Map(zones.map((z) => [z.id, z.timezone]));
  return snapshot;
}
