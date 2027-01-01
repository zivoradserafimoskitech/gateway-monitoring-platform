// An energy report: of a device, of a site, or of all sites. By days or months
// as the calendar has them where the devices are.
import { eq, type SQL } from "drizzle-orm";
import { TRPCError } from "@trpc/server";
import { meters, sites as siteTable } from "@db/schema";
import type { DeviceTime, Energies, Energy, EnergyReport, Peak, ReportDevice, SiteTime } from "@contracts/energy-report";
import { ENERGY_FLOWS } from "@contracts/devices";
import { calendarSpans, localDate, tzOffsetMs } from "@contracts/tz";
import { getDb } from "../queries/connection";
import { atSite, placesOf, type Place } from "../sites/places";
import { periodsOf, sumOf, type PeriodData } from "../telemetry/measured";

export interface ReportAsked {
  about: { meterId: number } | { siteId: number } | "all";
  /** The first and the last day. */
  from: string;
  to: string;
  by: "day" | "month";
  /** For devices that are at no site. */
  timezone: string;
  /** Without one, the devices of every organisation. */
  orgId?: number;
}

/** Devices times days: what takes a few seconds, and not minutes. */
const MOST_DEVICE_DAYS = 20_000;
const MOST_ROWS = 400;

const bad = (message: string) => new TRPCError({ code: "BAD_REQUEST", message });
const round = (x: number, digits = 3): number => Number(x.toFixed(digits));

export async function energyReport(asked: ReportAsked): Promise<EnergyReport> {
  const { about, by } = asked;
  const which: SQL | undefined =
    about === "all" ? (asked.orgId === undefined ? undefined : eq(meters.orgId, asked.orgId)) : "meterId" in about ? eq(meters.id, about.meterId) : atSite(about.siteId);
  const places = await placesOf(which);
  const zoneOf = (p: Place): string => p.site?.timezone ?? asked.timezone;
  const zones = [...new Set(places.map(zoneOf))];

  // What is still to come is left out: wherever a day has begun already, it is
  // in the report.
  const today = (zones.length > 0 ? zones : [asked.timezone]).map((zone) => localDate(zone, Date.now())).reduce((a, b) => (a > b ? a : b));
  const to = asked.to < today ? asked.to : today;
  if (asked.from > to) throw bad("The report would begin in the future");
  const days = Math.round((Date.parse(to) - Date.parse(asked.from)) / 86_400_000) + 1;
  const devices = places.flatMap((p) => p.devices);
  if (days * devices.length > MOST_DEVICE_DAYS || (by === "day" && days > MOST_ROWS)) {
    throw bad("That is too much for one report: ask for a shorter time, or for one site at a time");
  }

  const spans = new Map(zones.map((zone) => [zone, calendarSpans(zone, asked.from, to, by)]));
  const times = calendarSpans("UTC", asked.from, to, by).map((s) => s.label);
  const found = new Map<number, { times: DeviceTime[]; total: DeviceTime }>();
  for (const [zone, all] of spans) {
    const there = places.filter((p) => zoneOf(p) === zone).flatMap((p) => p.devices);
    for (const [id, periods] of await periodsOf(there, [all[0].start, ...all.map((s) => s.end)])) {
      found.set(id, { times: periods.times.map((t) => inZone(t, zone)), total: inZone(periods.total, zone) });
    }
  }

  const nameOf = new Map(devices.map((d) => [d.id, d.name]));
  const sites = "all" === about || "siteId" in about ? places.map((p) => balanced(p, found, times.length)) : [];
  return {
    about: about === "all" ? "all" : "meterId" in about ? "device" : "site",
    name: about === "all" ? null : "meterId" in about ? (devices[0]?.name ?? null) : await nameOfSite(about.siteId),
    from: asked.from,
    to,
    by,
    times,
    timezone: zones.length > 1 ? null : (zones[0] ?? asked.timezone),
    sites,
    together: sites.length > 1 ? { times: times.map((_, i) => allTogether(sites.map((s) => s.times[i]))), total: allTogether(sites.map((s) => s.total)) } : null,
    withoutGridMeter: about !== "all" && "meterId" in about ? [] : places.filter((p) => !p.grid).map((p) => p.name),
    devices: places.flatMap((p) =>
      p.devices.map(
        (d): ReportDevice => ({
          id: d.id,
          name: d.name,
          deviceType: d.deviceType,
          site: p.site?.name ?? null,
          partOf: d.partOfId === null ? null : (nameOf.get(d.partOfId) ?? null),
          ...found.get(d.id)!,
        }),
      ),
    ),
  };
}

/** Also of one where there is nothing. */
async function nameOfSite(id: number): Promise<string | null> {
  const [site] = await getDb().select({ name: siteTable.name }).from(siteTable).where(eq(siteTable.id, id)).limit(1);
  return site?.name ?? null;
}

const rounded = (e: Energy): Energy => ({ ...e, kwh: e.kwh === null ? null : round(e.kwh) });
const clockAt = (ms: number, zone: string): string => new Date(ms + tzOffsetMs(zone, new Date(ms))).toISOString().slice(0, 16);

const inZone = ({ energies, peak, powerFactor, coverage }: PeriodData, zone: string): DeviceTime => ({
  energies: Object.fromEntries(Object.entries(energies).map(([flow, e]) => [flow, rounded(e)])),
  peak: peak && { kw: round(peak.kw), at: clockAt(peak.at, zone) },
  powerFactor: powerFactor === null ? null : round(powerFactor),
  coverage: coverage === null ? null : round(coverage),
});

// ─── What a site took, gave and used ─────────────────────────────────────────

function balanced(place: Place, found: Map<number, { times: DeviceTime[]; total: DeviceTime }>, count: number): EnergyReport["sites"][number] {
  const at = (of: (d: { times: DeviceTime[]; total: DeviceTime }) => DeviceTime): SiteTime => {
    const grid = place.grid && of(found.get(place.grid.id)!);
    const sources = [...place.inverters, ...place.batteries].map((d) => of(found.get(d.id)!).energies);
    const energies: Energies = { ...grid?.energies };
    for (const flow of ENERGY_FLOWS) {
      const all = sources.flatMap((e) => e[flow] ?? []);
      if (all.length > 0) energies[flow] = sumOf(all);
    }
    return shares(energies, used(energies, grid !== null), grid?.peak ?? null);
  };
  return { name: place.name, times: Array.from({ length: count }, (_, i) => at((d) => d.times[i])), total: at((d) => d.total) };
}

/** What came in and did not go out. Nobody knows it without the grid meter. */
function used(energies: Energies, metered: boolean): Energy | null {
  const { importKwh, exportKwh, producedKwh, chargedKwh, dischargedKwh } = energies;
  if (!metered || !importKwh) return null;
  if (importKwh.kwh === null) return importKwh;
  const turned = (e: Energy | undefined): Energy[] => (e ? [{ ...e, kwh: e.kwh === null ? null : -e.kwh }] : []);
  const all = sumOf([importKwh, producedKwh ?? [], dischargedKwh ?? [], turned(exportKwh), turned(chargedKwh)].flat());
  // A meter that does not count what is fed in, where something could be.
  return !exportKwh && (producedKwh || dischargedKwh) ? { ...all, quality: "estimated" } : all;
}

const share = (part: number, whole: number): number | null => (whole > 0 ? round(Math.min(1, Math.max(0, part / whole))) : null);

function shares(energies: Energies, used: Energy | null, peak: Peak | null): SiteTime {
  const { importKwh, exportKwh, producedKwh } = energies;
  return {
    energies: Object.fromEntries(Object.entries(energies).map(([flow, e]) => [flow, rounded(e)])),
    used: used && rounded(used),
    ownUse: producedKwh?.kwh != null && exportKwh?.kwh != null ? share(producedKwh.kwh - exportKwh.kwh, producedKwh.kwh) : null,
    selfSufficiency: used?.kwh != null && importKwh?.kwh != null && producedKwh ? share(used.kwh - importKwh.kwh, used.kwh) : null,
    peak,
  };
}

/** Of several sites. What all of them used is known only if it is of each. */
function allTogether(sites: SiteTime[]): SiteTime {
  const energies: Energies = {};
  for (const flow of ENERGY_FLOWS) {
    const all = sites.flatMap((s) => s.energies[flow] ?? []);
    if (all.length > 0) energies[flow] = sumOf(all);
  }
  const used = sites.flatMap((s) => s.used ?? []);
  return shares(energies, used.length === sites.length ? sumOf(used) : null, null);
}
