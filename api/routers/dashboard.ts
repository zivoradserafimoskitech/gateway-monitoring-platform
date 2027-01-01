import { z } from "zod";
import { desc } from "drizzle-orm";
import { alarmCounts, locatedAlarms, visibleAlarms } from "../alarms/located";
import { createRouter, authed } from "../middleware";
import { getDb } from "../queries/connection";
import { gateways, meters, alarms, sites } from "@db/schema";
import type { EnergyFlow } from "@contracts/devices";
import { isTimeZone, localDate, startOfDay } from "@contracts/tz";
import { isSuper, orgWhere, type Caller } from "../lib/org-scope";
import { placesOf, type Place, type PlacedDevice } from "../sites/places";
import { currentValue, energySince, newestReadings, powerTogether } from "../telemetry/measured";

// Every open page asks for the same every few seconds: it is worked out once
// for all of an organisation.
function remembered<T>(keepMs: number, work: (user: Caller | null, input: string) => Promise<T>): (user: Caller | null, input: string) => Promise<T> {
  const kept = new Map<string, { at: number; result: Promise<T> }>();
  return (user, input) => {
    const key = `${isSuper(user) ? "all" : user?.orgId} ${input}`;
    const known = kept.get(key);
    if (known && Date.now() - known.at < keepMs) return known.result;
    const result = work(user, input);
    kept.set(key, { at: Date.now(), result });
    result.catch(() => kept.delete(key));
    if (kept.size > 500) for (const [k, v] of kept) if (Date.now() - v.at >= keepMs) kept.delete(k);
    return result;
  };
}

/** The devices whose power can be added up: see sites/places.ts. */
interface Counted {
  grid: PlacedDevice[];
  inverters: PlacedDevice[];
  batteries: PlacedDevice[];
}
const counted = (places: Place[]): Counted => ({
  grid: places.flatMap((p) => p.grid ?? []),
  inverters: places.flatMap((p) => p.inverters),
  batteries: places.flatMap((p) => p.batteries),
});
const ids = (devices: PlacedDevice[]): number[] => devices.map((d) => d.id);

const overview = remembered(5_000, async (user, timezone) => {
  const db = getDb();
  const [gatewayRows, places, alarmsNow, siteRows] = await Promise.all([
    db.select({ status: gateways.status }).from(gateways).where(orgWhere(user, gateways.orgId)),
    placesOf(orgWhere(user, meters.orgId)),
    alarmCounts(user),
    db.select({ id: sites.id }).from(sites).where(orgWhere(user, sites.orgId)),
  ]);
  const { grid, inverters, batteries } = counted(places);
  const all = [...grid, ...inverters, ...batteries];
  // A day begins at midnight where the device is.
  const sinceOf = new Map(
    places.flatMap((p) => {
      const zone = p.site?.timezone ?? timezone;
      const since = startOfDay(zone, localDate(zone, Date.now()));
      return p.devices.map((d) => [d.id, since] as const);
    }),
  );
  const [readings, energies] = await Promise.all([
    newestReadings(ids(all)),
    energySince(all.map((d) => ({ ...d, since: sinceOf.get(d.id)! }))),
  ]);

  const valueOf = (d: PlacedDevice, key: string): number | null => (d.status === "online" ? currentValue(readings.get(d.id), key) : null);
  const now = (devices: PlacedDevice[], key: string): number | null => {
    const values = devices.flatMap((d) => valueOf(d, key) ?? []);
    return values.length === 0 ? null : values.reduce((a, b) => a + b, 0);
  };
  const today = (devices: PlacedDevice[], flow: EnergyFlow): number | null => {
    const values = devices.flatMap((d) => energies.get(d.id)?.[flow] ?? []);
    return values.length === 0 ? null : values.reduce((a, b) => a + b, 0);
  };
  // Behind a hybrid inverter there is a battery: what it gives comes out of
  // the inverter as well, and is not from the sun.
  const behind = now(inverters, "batteryPowerKw");
  const own = now(batteries, "batteryPowerKw");
  const output = now(inverters, "activePowerKw");
  const storing = [...batteries, ...inverters];
  const day = {
    importKwh: today(grid, "importKwh"),
    exportKwh: today(grid, "exportKwh"),
    producedKwh: today(inverters, "producedKwh"),
    chargedKwh: today(storing, "chargedKwh"),
    dischargedKwh: today(storing, "dischargedKwh"),
  };
  // What is used shows only where the meter at the grid connection is known.
  const unmetered = places.filter((p) => !p.grid && p.devices.some((d) => d.deviceType !== "weather"));
  const silent = (devices: PlacedDevice[], key: string): boolean => devices.some((d) => valueOf(d, key) === null);
  const devices = places.flatMap((p) => p.devices);
  return {
    gatewaysOnline: gatewayRows.filter((g) => g.status === "online").length,
    gatewaysTotal: gatewayRows.length,
    metersOnline: devices.filter((d) => d.status === "online").length,
    metersTotal: devices.length,
    activeAlarms: alarmsNow.active,
    sitesTotal: siteRows.length,
    /** Null: there is no such device. */
    grid: grid.length === 0 ? null : { kw: now(grid, "activePowerKw"), importKwh: day.importKwh, exportKwh: day.exportKwh },
    pv: inverters.length === 0 ? null : { kw: output === null ? null : output - (behind ?? 0), producedKwh: day.producedKwh },
    battery:
      batteries.length === 0 && behind === null
        ? null
        : { kw: behind === null && own === null ? null : (behind ?? 0) + (own ?? 0), chargedKwh: day.chargedKwh, dischargedKwh: day.dischargedKwh },
    used:
      grid.length === 0 || unmetered.length > 0
        ? null
        : {
            kw: silent(grid, "activePowerKw") ? null : now(grid, "activePowerKw")! + (output ?? 0) + (own ?? 0),
            kwh: day.importKwh === null ? null : day.importKwh - (day.exportKwh ?? 0) + (day.producedKwh ?? 0) + (day.dischargedKwh ?? 0) - (day.chargedKwh ?? 0),
            /** One of the sources does not say what it gives at the moment. */
            roughly: silent(inverters, "activePowerKw") || silent(batteries, "batteryPowerKw"),
          },
    /** Of their meters, nobody has said which is at the grid connection. */
    sitesWithoutGridMeter: unmetered.filter((p) => p.site && p.devices.some((d) => d.deviceType === "meter")).map((p) => ({ id: p.site!.id, name: p.site!.name })),
  };
});

/** For how many hours, and in what steps. */
const TREND_STEP_SEC: Record<number, number> = { 1: 60, 24: 900, 168: 900, 720: 3600 };

const powerTrend = remembered(15_000, async (user, input) => {
  const hours = Number(input);
  const step = TREND_STEP_SEC[hours];
  const to = Date.now();
  const from = Math.floor((to - hours * 3_600_000) / (step * 1000)) * step * 1000;
  const { grid, inverters, batteries } = counted(await placesOf(orgWhere(user, meters.orgId)));
  const [gridKw, output, behind, own] = await Promise.all([
    powerTogether(ids(grid), "activePowerKw", from, to, step),
    powerTogether(ids(inverters), "activePowerKw", from, to, step),
    powerTogether(ids(inverters), "batteryPowerKw", from, to, step),
    powerTogether(ids(batteries), "batteryPowerKw", from, to, step),
  ]);
  const starts = [...new Set([...gridKw.keys(), ...output.keys(), ...own.keys()])].sort((a, b) => a - b);
  const points = starts.map((start) => {
    const battery = [behind.get(start), own.get(start)].filter((kw) => kw !== undefined);
    const pv = output.get(start);
    return {
      ts: new Date(start),
      gridKw: gridKw.get(start) ?? null,
      pvKw: pv === undefined ? null : pv - (behind.get(start) ?? 0),
      batteryKw: battery.length === 0 ? null : battery.reduce((a, b) => a + b, 0),
    };
  });
  return { from: new Date(from), to: new Date(to), stepMs: step * 1000, points };
});

export const dashboardRouter = createRouter({
  overview: authed
    // The zone of whoever looks: for devices that are at no site.
    .input(z.object({ timezone: z.string().max(64).refine(isTimeZone, "Unknown time zone") }).optional())
    .query(({ ctx, input }) => overview(ctx.user, input?.timezone ?? "UTC")),

  powerTrend: authed
    .input(z.object({ hours: z.union([z.literal(1), z.literal(24), z.literal(168), z.literal(720)]) }))
    .query(({ ctx, input }) => powerTrend(ctx.user, String(input.hours))),

  /** The newest, over or not. */
  recentAlarms: authed.query(async ({ ctx }) => {
    const rows = await locatedAlarms().where(visibleAlarms(ctx.user)).orderBy(desc(alarms.triggeredAt), desc(alarms.id)).limit(8);
    return rows.map(({ alarm, timezone: _zone, ...at }) => ({ ...alarm, ...at }));
  }),
});
