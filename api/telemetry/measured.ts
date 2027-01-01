// What was measured, as pages, reports and other systems need it: energies,
// averages, current values. One calculation for both stores.
import {
  asDeviceType,
  COUNTERS_OF,
  ENERGY_FLOWS,
  FLOW_OF,
  isEnergyCounter,
  PRIMARY_POWER_KEY,
  type EnergyCounter,
  type EnergyFlow,
} from "@contracts/devices";
import type { Energies, Energy } from "@contracts/energy-report";
import { env } from "../lib/env";
import { Amount, energyBetween, flows, telling, type CounterReading, type Flow } from "./energy";
import { getTelemetryStore } from "./store";
import { QUARTER_MS, quarterOf, readingsOf, summarise, type Spread, type Summary } from "./summary";
import type { Bucket, Newest, Readings, Wanted } from "./types";

const DEVICES_AT_ONCE = 50;
/** What passed at the edge of a time shows from the readings around it. */
const MARGIN_MS = 2 * 3_600_000;

export interface Device {
  id: number;
  deviceType: string;
}

const partsOf = <T>(all: T[], size = DEVICES_AT_ONCE): T[][] =>
  Array.from({ length: Math.ceil(all.length / size) }, (_, i) => all.slice(i * size, (i + 1) * size));

function groupsOf<T, K>(all: T[], key: (item: T) => K): Map<K, T[]> {
  const groups = new Map<K, T[]>();
  for (const item of all) {
    const same = groups.get(key(item));
    if (same) same.push(item);
    else groups.set(key(item), [item]);
  }
  return groups;
}

/** From where on there are only samples. */
const doneTo = async (): Promise<number> => (await getTelemetryStore().progress())?.to ?? quarterOf(Date.now());

/** The quarters of [from, to) of each device: the stored ones, and those that
 *  are not stored yet made from the samples. In order of time. */
export async function quarters(meterIds: number[], from: number, to: number, want: Wanted): Promise<Map<number, Summary[]>> {
  const store = getTelemetryStore();
  const done = await doneTo();
  const stored = from < done ? await store.summaries(meterIds, from, Math.min(to, done), want) : [];
  const fresh = to > done ? summarise(await store.samples(meterIds, Math.max(from, done), to)) : [];
  return groupsOf([...stored, ...fresh], (s) => s.meterId);
}

// ─── Energy ──────────────────────────────────────────────────────────────────

const powerKey = (d: Device): string => PRIMARY_POWER_KEY[asDeviceType(d.deviceType)];
const countersOf = (d: Device): readonly EnergyCounter[] => COUNTERS_OF[asDeviceType(d.deviceType)];

/** Which way the power of a device flows when this counter goes up. */
const DIRECTION: Record<EnergyCounter, 1 | -1> = {
  energyImportKwh: 1,
  energyExportKwh: -1,
  energyTotalKwh: 1,
  dischargeEnergyTotalKwh: 1,
  chargeEnergyTotalKwh: -1,
};

/** The quarters of these devices in [from, to), and the counters next to it. */
async function read(devices: Device[], from: number, to: number, stats: string[] = []): Promise<Map<number, Summary[]>> {
  const found = await quarters(devices.map((d) => d.id), from - MARGIN_MS, to + MARGIN_MS, { counters: true, stats });
  // A device that was silent for longer: its last reading before, and its first
  // one after.
  const alone = devices.filter(({ id }) => {
    const counted = (found.get(id) ?? []).filter((s) => Object.keys(s.counters).length > 0);
    return counted.length === 0 || counted[0].start > from || (counted.at(-1)!.start < to - QUARTER_MS && to < Date.now());
  });
  if (alone.length > 0) {
    for (const s of await getTelemetryStore().neighbours(alone.map((d) => d.id), from - MARGIN_MS, to + MARGIN_MS)) {
      const own = found.get(s.meterId) ?? [];
      if (s.start < from) own.unshift(s);
      else own.push(s);
      found.set(s.meterId, own);
    }
  }
  return found;
}

type ByFlow<T> = Partial<Record<EnergyFlow, T>>;
const each = <T, R>(all: ByFlow<T>, f: (item: T) => R): ByFlow<R> => Object.fromEntries(Object.entries(all).map(([flow, item]) => [flow, f(item)]));

/** What its counters say that has passed; null when it has none. */
function fromCounters(device: Device, found: Summary[]): ByFlow<Flow[]> | null {
  const passed: ByFlow<Flow[]> = {};
  for (const counter of countersOf(device)) {
    const readings = readingsOf(found, counter);
    if (readings.length > 0) passed[FLOW_OF[counter]] = flows(readings);
  }
  return Object.keys(passed).length > 0 ? passed : null;
}

/** Without a counter: from the average power, which is an estimate. */
function fromPower(device: Device, found: Summary[], edges: number[]): ByFlow<Energy[]> {
  const key = powerKey(device);
  const now = Date.now();
  const measured = found.filter((s) => s.stats[key]);
  if (measured.length === 0) return {};
  // The power of an inverter says nothing about the battery behind it.
  const counters = device.deviceType === "inverter" ? (["energyTotalKwh"] as const) : countersOf(device);
  return Object.fromEntries(
    counters.map((counter) => {
      const passed = measured.map((s): Flow => {
        const to = Math.max(s.start, Math.min(s.start + s.minutes * 60_000, now));
        const kw = Math.max(0, s.stats[key][0] * DIRECTION[counter]);
        return { from: s.start, to, kwh: (kw * (to - s.start)) / 3_600_000, restart: false };
      });
      return [FLOW_OF[counter], energyBetween(edges, passed).map((e) => (e.kwh === null ? e : { ...e, quality: "estimated" as const }))];
    }),
  );
}

/** One for each time between the edges. */
const byTime = (energies: ByFlow<Energy[]>, edges: number[]): Energies[] => edges.slice(1).map((_, i) => each(energies, (all) => all[i]));

/** The energy of each device in the times between `edges`. */
export async function energyOf(devices: Device[], edges: number[]): Promise<Map<number, Energies[]>> {
  const result = new Map<number, Energies[]>();
  for (const part of partsOf(devices.filter((d) => countersOf(d).length > 0))) {
    const found = await read(part, edges[0], edges.at(-1)!);
    const without = part.filter((d) => {
      const passed = fromCounters(d, found.get(d.id) ?? []);
      if (passed) result.set(d.id, byTime(each(passed, (f) => energyBetween(edges, f)), edges));
      return !passed;
    });
    if (without.length === 0) continue;
    const power = await quarters(without.map((d) => d.id), quarterOf(edges[0]), edges.at(-1)!, { stats: [...new Set(without.map(powerKey))] });
    for (const d of without) result.set(d.id, byTime(fromPower(d, power.get(d.id) ?? [], edges), edges));
  }
  return result;
}

// ─── Days of a report ────────────────────────────────────────────────────────

/** What a device did in one time. */
export interface PeriodData {
  energies: Energies;
  /** The highest demand: what the device says itself, otherwise the highest
   *  average of a quarter. `at` is when it began, in epoch ms. */
  peak: { kw: number; at: number } | null;
  /** The average, by how much power there was. */
  powerFactor: number | null;
  /** The share of the time, as far as it has passed, for which there is data. */
  coverage: number | null;
}

/** So many quarters are in memory at once: a year of two devices, or a month of
 *  twenty. */
const QUARTERS_AT_ONCE = 70_000;
const DEVICES_OF_A_REPORT = 20;

/** The times between the edges in pieces: each begins with the edge the one
 *  before it ends with. */
function piecesOf(edges: number[], devices: number): number[][] {
  const longest = (QUARTERS_AT_ONCE / devices) * QUARTER_MS;
  const pieces: number[][] = [];
  for (let i = 1; i < edges.length; i++) {
    const last = pieces.at(-1);
    if (last && edges[i] - last[0] <= longest) last.push(edges[i]);
    else pieces.push([edges[i - 1], edges[i]]);
  }
  return pieces;
}

/** What each device did in the times between `edges`, and in all of it. */
export async function periodsOf(devices: Device[], edges: number[]): Promise<Map<number, { times: PeriodData[]; total: PeriodData }>> {
  const result = new Map<number, { times: PeriodData[]; total: PeriodData }>();
  const now = Date.now();
  for (const part of partsOf(devices, DEVICES_OF_A_REPORT)) {
    const stats = [...new Set(["demandKw", "powerFactor", ...part.map(powerKey)])];
    const accounts = part.map((d) => new Account(d, edges[0], edges.at(-1)!, now));
    for (const piece of piecesOf(edges, part.length)) {
      const found = await read(part, piece[0], piece.at(-1)!, stats);
      for (const a of accounts) a.add(found.get(a.device.id) ?? [], piece);
    }
    for (const a of accounts) result.set(a.device.id, { times: a.times, total: a.total() });
  }
  return result;
}

/** What is known about one device, piece by piece. */
class Account {
  readonly times: PeriodData[] = [];
  readonly device: Device;
  private readonly from: number;
  private readonly to: number;
  private readonly now: number;
  /** Of all the time there is until now. */
  private readonly counted: ByFlow<Amount> = {};
  /** It has no counter that could be read. */
  private byPower = false;
  private readonly factor = { sum: 0, weight: 0 };
  private readonly time = { covered: 0, passed: 0 };

  constructor(device: Device, from: number, to: number, now: number) {
    this.device = device;
    this.from = from;
    this.to = to;
    this.now = now;
  }

  add(found: Summary[], edges: number[]): void {
    const passed = fromCounters(this.device, found);
    if (!passed) this.byPower ||= found.length > 0;
    for (const [flow, all] of Object.entries(passed ?? {}) as Array<[EnergyFlow, Flow[]]>) {
      const amount = (this.counted[flow] ??= new Amount(this.from, Math.max(this.from + 1, Math.min(this.to, this.now))));
      // What passed over the edge of a piece is seen twice. It belongs to the
      // one in which it ended.
      for (const f of all) if (f.to > edges[0] && (f.to <= edges.at(-1)! || edges.at(-1) === this.to)) amount.add(f);
    }
    const energies = byTime(passed ? each(passed, (f) => energyBetween(edges, f)) : fromPower(this.device, found, edges), edges);
    const pause = usualPause(found);
    edges.slice(1).forEach((end, i) => {
      const there = found.filter((s) => s.start >= edges[i] && s.start < end);
      const factor = { sum: 0, weight: 0 };
      for (const { stats, minutes } of there) {
        if (!stats.powerFactor) continue;
        const weight = Math.max(Math.abs(stats.activePowerKw?.[0] ?? 0), 1e-6) * minutes;
        factor.sum += Math.abs(stats.powerFactor[0]) * weight;
        factor.weight += weight;
      }
      const passed = Math.max(0, Math.min(end, this.now) - edges[i]);
      const covered = Math.min(passed, there.reduce((ms, s) => ms + s.minutes * 60_000 + pause, 0));
      this.factor.sum += factor.sum;
      this.factor.weight += factor.weight;
      this.time.covered += covered;
      this.time.passed += passed;
      this.times.push({
        energies: energies[i],
        peak: peakOf(this.device, there),
        powerFactor: factor.weight > 0 ? factor.sum / factor.weight : null,
        coverage: passed > 0 ? covered / passed : null,
      });
    });
  }

  total(): PeriodData {
    const energies: Energies = {};
    for (const flow of ENERGY_FLOWS) {
      const all = this.times.flatMap((t) => t.energies[flow] ?? []);
      if (all.length === 0) continue;
      // Over all of it more is known than about its parts: what passed in a gap
      // is uncertain only as to the day.
      energies[flow] = (!this.byPower && this.counted[flow]?.energy) || sumOf(all);
    }
    const peaks = this.times.flatMap((t) => t.peak ?? []);
    return {
      energies,
      peak: peaks.length > 0 ? peaks.reduce((a, b) => (b.kw > a.kw ? b : a)) : null,
      powerFactor: this.factor.weight > 0 ? this.factor.sum / this.factor.weight : null,
      coverage: this.time.passed > 0 ? this.time.covered / this.time.passed : null,
    };
  }
}

/** Several energies together; what is missing makes it less certain. */
export function sumOf(all: Energy[]): Energy {
  const known = all.filter((e) => e.kwh !== null);
  if (known.length === 0) return { kwh: null, quality: "missing", restart: false };
  return {
    kwh: known.reduce((sum, e) => sum + e.kwh!, 0),
    quality: all.every((e) => e.quality === "measured") ? "measured" : "estimated",
    restart: known.some((e) => e.restart),
  };
}

function peakOf(device: Device, found: Summary[]): PeriodData["peak"] {
  if (device.deviceType !== "meter" && device.deviceType !== "inverter") return null;
  const reported = found.some((s) => s.stats.demandKw);
  let peak: PeriodData["peak"] = null;
  for (const s of found) {
    const kw = reported ? s.stats.demandKw?.[2] : s.stats[powerKey(device)]?.[0];
    if (kw != null && (peak === null || kw > peak.kw)) peak = { kw: Math.max(0, kw), at: s.start };
  }
  return peak;
}

/** How long it is usually silent after a quarter with data, in ms: nothing is
 *  missing between two reports of a device that sends one every hour. */
function usualPause(found: Summary[]): number {
  const pauses = found.slice(1).map((s, i) => Math.max(0, s.start - found[i].start - found[i].minutes * 60_000));
  return pauses.sort((a, b) => a - b)[Math.floor(pauses.length / 2)] ?? 0;
}

// ─── The energy of today ─────────────────────────────────────────────────────
// Pages ask for it every few seconds. It is read from the quarters once each
// time another one is stored; in between, the newest value of the counter is
// all there is to add.
const today = new Map<number, { since: number; done: number; counters: Partial<Record<EnergyCounter, CounterReading[]>> }>();

/** The energy of each device since its own beginning, until now. */
export async function energySince(devices: Array<Device & { since: number }>): Promise<Map<number, Partial<Record<EnergyFlow, number>>>> {
  const done = await doneTo();
  const now = Date.now();
  const unknown = devices.filter((d) => today.get(d.id)?.since !== d.since || today.get(d.id)?.done !== done);
  for (const [since, all] of groupsOf(unknown, (d) => d.since)) {
    for (const part of partsOf(all)) {
      const found = await read(part, since, now);
      for (const d of part) {
        const counters: Partial<Record<EnergyCounter, CounterReading[]>> = {};
        for (const counter of countersOf(d)) {
          const readings = readingsOf(found.get(d.id) ?? [], counter);
          if (readings.length > 0) counters[counter] = telling(readings);
        }
        today.set(d.id, { since, done, counters });
      }
    }
  }
  const newest = await newestReadings(devices.map((d) => d.id));
  const result = new Map<number, Partial<Record<EnergyFlow, number>>>();
  const without: typeof devices = [];
  for (const d of devices) {
    const energies: Partial<Record<EnergyFlow, number>> = {};
    const { counters } = today.get(d.id)!;
    for (const counter of countersOf(d)) {
      const readings = [...(counters[counter] ?? [])];
      const last = newest.get(d.id)?.[counter];
      if (last && last.at > (readings.at(-1)?.at ?? -Infinity)) readings.push(last);
      const kwh = readings.length > 1 ? energyBetween([d.since, now], flows(readings))[0].kwh : null;
      if (kwh !== null) energies[FLOW_OF[counter]] = kwh;
    }
    if (Object.keys(energies).length === 0) without.push(d);
    else result.set(d.id, energies);
  }
  for (const [since, all] of groupsOf(without, (d) => d.since)) {
    const power = await quarters(all.map((d) => d.id), since, now, { stats: [...new Set(all.map(powerKey))] });
    for (const d of all) {
      const energies = Object.entries(fromPower(d, power.get(d.id) ?? [], [since, now]));
      result.set(d.id, Object.fromEntries(energies.flatMap(([flow, [e]]) => (e.kwh === null ? [] : [[flow, e.kwh]]))));
    }
  }
  return result;
}

// ─── Current values ──────────────────────────────────────────────────────────

/** What each device reported last, metric by metric, however long ago; and what
 *  it could not say since then. */
export const newestOf = (meterIds: number[]): Promise<Map<number, Newest>> => getTelemetryStore().newest(meterIds);

export const newestReadings = async (meterIds: number[]): Promise<Map<number, Readings>> =>
  new Map([...(await newestOf(meterIds))].map(([id, { readings }]) => [id, readings]));

/** When it last answered, epoch ms. */
export const answeredAt = ({ readings, rejected }: Newest): number =>
  [...Object.values(readings), ...Object.values(rejected)].reduce((last, { at }) => Math.max(last, at), 0);

/**
 * What control decisions are made from: only readings that are not older than
 * this. A battery is never driven by an old one; a device that has none is
 * absent.
 */
export async function recentReadings(meterIds: number[], maxAgeMs = env.controlTelemetryMaxAgeMs): Promise<Map<number, Readings>> {
  const since = Date.now() - maxAgeMs;
  const recent = [...(await newestReadings(meterIds))].map(
    ([id, readings]): [number, Readings] => [id, Object.fromEntries(Object.entries(readings).filter(([, r]) => r.at >= since))],
  );
  return new Map(recent.filter(([, readings]) => Object.keys(readings).length > 0));
}

/** The value of a metric, if it came with the last ones of the device: one that
 *  it no longer reports, or has had no value for a while, says nothing about
 *  now. */
export function currentValue(newest: Newest | undefined, key: string): number | null {
  const reading = newest?.readings[key];
  return reading && reading.at >= answeredAt(newest!) - QUARTER_MS ? reading.value : null;
}

// ─── The course of things ────────────────────────────────────────────────────

export interface Point extends Bucket {
  /** Made from longer times than were asked for: the samples are gone. */
  estimated: boolean;
}

/** One spread of several, each of which counts for as long as it lasted. */
function together(parts: Array<{ spread: Spread; ms: number }>): Spread | null {
  if (parts.length === 0) return null;
  const known = (i: 1 | 2) => parts.flatMap(({ spread }) => (spread[i] === null ? [] : [spread[i]]));
  const [low, high] = [known(1), known(2)];
  return [
    parts.reduce((sum, p) => sum + p.spread[0] * p.ms, 0) / parts.reduce((sum, p) => sum + p.ms, 0),
    low.length > 0 ? low.reduce((a, b) => Math.min(a, b)) : null,
    high.length > 0 ? high.reduce((a, b) => Math.max(a, b)) : null,
  ];
}

/** Buckets made from quarters. */
async function fromQuarters(meterId: number, keys: string[], from: number, to: number, bucketMs: number): Promise<Point[]> {
  const want = { counters: keys.some(isEnergyCounter), stats: keys.filter((k) => !isEnergyCounter(k)) };
  const parts = new Map<number, Array<{ s: Summary; ms: number }>>();
  for (const s of (await quarters([meterId], from - 3_600_000, to, want)).get(meterId) ?? []) {
    const end = s.start + s.minutes * 60_000;
    for (let at = Math.floor(s.start / bucketMs) * bucketMs; at < Math.min(end, to); at += bucketMs) {
      const ms = Math.min(end, at + bucketMs) - Math.max(s.start, at);
      if (at < from || ms <= 0) continue;
      const own = parts.get(at);
      if (own) own.push({ s, ms });
      else parts.set(at, [{ s, ms }]);
    }
  }
  return [...parts]
    .sort(([a], [b]) => a - b)
    .map(([start, of]) => {
      const spreadOf = (key: string): Spread | null => {
        if (!isEnergyCounter(key)) return together(of.flatMap(({ s, ms }) => (s.stats[key] ? [{ spread: s.stats[key], ms }] : [])));
        const shown = of.flatMap(({ s }) => readingsOf([s], key)).filter((r) => r.at < start + bucketMs);
        return shown.length === 0 ? null : [Math.max(...shown.map((r) => r.value)), shown[0].value, shown.at(-1)!.value];
      };
      return {
        start,
        values: Object.fromEntries(keys.map((key) => [key, spreadOf(key)])),
        samples: Math.max(1, Math.round(of.reduce((n, { s, ms }) => n + (s.samples * ms) / (s.minutes * 60_000), 0))),
        estimated: of.some(({ s }) => s.minutes * 60_000 > bucketMs),
      };
    });
}

/** The course of some metrics of a device in [from, to), both a multiple of
 *  `bucketSec`: averages, with the lowest and the highest value. Of a counter,
 *  what it showed. Times without any sample are left out. */
export async function seriesOf(meterId: number, keys: string[], from: number, to: number, bucketSec: number): Promise<Point[]> {
  const bucketMs = bucketSec * 1000;
  if (bucketMs % QUARTER_MS === 0) return fromQuarters(meterId, keys, from, to, bucketMs);
  // Shorter ones come from the samples, for as long as there are any.
  const store = getTelemetryStore();
  const oldest = (await store.oldestSample([meterId])).get(meterId) ?? to;
  const samplesFrom = Math.min(to, Math.max(from, Math.floor(oldest / bucketMs) * bucketMs));
  const [before, after] = await Promise.all([
    from < samplesFrom ? fromQuarters(meterId, keys, from, samplesFrom, bucketMs) : [],
    samplesFrom < to ? store.buckets(meterId, keys, samplesFrom, to, bucketSec) : [],
  ]);
  return [...before, ...after.map((b) => ({ ...b, estimated: false }))];
}

/** A device that has said nothing for this long is not in the sum any more. */
const HOLDS_MS = 5 * 60_000;

/** The average power of these devices together, in buckets of `bucketSec`. */
export async function powerTogether(meterIds: number[], key: string, from: number, to: number, bucketSec: number): Promise<Map<number, number>> {
  const store = getTelemetryStore();
  const sums = new Map<number, number>();
  if (meterIds.length === 0) return sums;
  const add = (start: number, kw: number) => sums.set(start, (sums.get(start) ?? 0) + kw);
  const bucketMs = bucketSec * 1000;
  if (bucketMs < QUARTER_MS) {
    // In a bucket this short some report and others do not: each keeps its
    // value until the next one.
    for (const own of groupsOf(await store.averages(meterIds, key, from - HOLDS_MS, to, bucketSec), (a) => a.meterId).values()) {
      own.sort((a, b) => a.start - b.start);
      own.forEach((a, i) => {
        const until = Math.min(own[i + 1]?.start ?? to, a.start + HOLDS_MS, to);
        for (let at = a.start; at < until; at += bucketMs) if (at >= from) add(at, a.value);
      });
    }
    return sums;
  }
  const done = await doneTo();
  for (const [start, kw] of await store.sums(meterIds, key, from, Math.min(to, done))) add(start, kw);
  for (const a of await store.averages(meterIds, key, Math.max(from, done), to, QUARTER_MS / 1000)) add(a.start, a.value);
  if (bucketMs === QUARTER_MS) return sums;
  return new Map(
    [...groupsOf([...sums], ([start]) => Math.floor(start / bucketMs) * bucketMs)].map(([start, all]) => [
      start,
      all.reduce((sum, [, kw]) => sum + kw, 0) / all.length,
    ]),
  );
}
