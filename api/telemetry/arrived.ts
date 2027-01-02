// What a batch of samples changes besides adding them: the same for both stores.
import { quarterOf, QUARTER_MS, type Spread, type Summary } from "./summary";
import { parseJson } from "../queries/json";
import type { Bucket, Newest, Reason, StateChange, TelemetryRow } from "./types";

/** A quarter is summarised some time after it is over (upkeep.ts). What comes
 *  later than this may be too late for that, and is noted. */
export const LATE_MS = 60_000;

/** Clocks of two replicas differ a little. A value from further ahead than that
 *  is not news, and must not stand in the way of the next one. */
export const CLOCK_SKEW_MS = 5_000;

/** A metric that has been silent for this long while others came is no longer
 *  one of the device: its profile was changed. */
const GONE_MS = 7 * 86_400_000;

/** Those with something to keep as a sample. */
export const withValues = (rows: TelemetryRow[]): TelemetryRow[] => rows.filter((r) => Object.keys(r.values).length > 0);

/** The quarters these samples belong to that may be summarised already. */
export function lateQuarters(rows: TelemetryRow[], now = Date.now()): Array<{ meterId: number; start: number }> {
  const found = new Map<string, { meterId: number; start: number }>();
  for (const { meterId, ts } of withValues(rows)) {
    const start = quarterOf(ts.getTime());
    if (start + QUARTER_MS + LATE_MS <= now) found.set(`${meterId}/${start}`, { meterId, start });
  }
  // In one order, so that two replicas do not wait for each other.
  return [...found.values()].sort((a, b) => a.meterId - b.meterId || a.start - b.start);
}

/** The newest of a device as it is stored: { metric: [value, epoch ms] }, and
 *  { metric: [epoch ms, why not, value] } for what could not be used. */
export interface Stored {
  readings: Record<string, [value: number, at: number]>;
  rejected: Record<string, [at: number, reason: Reason, value: number | null]>;
}

export const asStored = (row: { readings: unknown; rejected: unknown }): Stored => ({
  readings: parseJson<Stored["readings"]>(row.readings) ?? {},
  rejected: parseJson<Stored["rejected"]>(row.rejected) ?? {},
});

export function asNewest(row: { readings: unknown; rejected: unknown }): Newest {
  const { readings, rejected } = asStored(row);
  return {
    readings: Object.fromEntries(Object.entries(readings).map(([key, [value, at]]) => [key, { value, at }])),
    rejected: Object.fromEntries(Object.entries(rejected).map(([key, [at, reason, value]]) => [key, { at, reason, value }])),
  };
}

const since = <T>(all: Record<string, T>, at: (item: T) => number, from: number): Record<string, T> =>
  Object.fromEntries(Object.entries(all).filter(([, item]) => at(item) > from));

export interface Update {
  /** The newest of each device that has anything new. */
  newest: Array<{ meterId: number } & Stored>;
  /** The states that changed, in the order in which they came. */
  changes: StateChange[];
}

/** What is different after these samples. */
export function updated(stored: Map<number, Stored>, rows: TelemetryRow[], now = Date.now()): Update {
  const changed = new Map<number, Stored>();
  const changes: StateChange[] = [];
  for (const { meterId, ts, values, rejected = {}, states = [] } of rows) {
    const at = ts.getTime();
    if (at > now + CLOCK_SKEW_MS) continue;
    let device = changed.get(meterId);
    if (!device) {
      const before = stored.get(meterId);
      changed.set(meterId, (device = { readings: { ...before?.readings }, rejected: { ...before?.rejected } }));
    }
    for (const [key, value] of Object.entries(values)) {
      if (typeof value !== "number" || !Number.isFinite(value)) continue;
      const last = device.readings[key];
      if (!last || last[1] <= at) {
        if (last && last[0] !== value && states.includes(key)) changes.push({ meterId, metric: key, at, was: last[0], value });
        device.readings[key] = [value, at];
      }
      if (device.rejected[key]?.[0] <= at) delete device.rejected[key];
    }
    for (const [key, [reason, value]] of Object.entries(rejected)) {
      const known = Math.max(device.readings[key]?.[1] ?? 0, device.rejected[key]?.[0] ?? 0);
      if (at >= known) device.rejected[key] = [at, reason, value];
    }
  }
  const newest = [...changed]
    .filter(([, d]) => Object.keys(d.readings).length + Object.keys(d.rejected).length > 0)
    .sort(([a], [b]) => a - b)
    .map(([meterId, { readings, rejected }]) => {
      const from = Math.max(...Object.values(readings).map(([, at]) => at), ...Object.values(rejected).map(([at]) => at)) - GONE_MS;
      return { meterId, readings: since(readings, ([, at]) => at, from), rejected: since(rejected, ([at]) => at, from) };
    });
  return { newest, changes };
}

/** Rows that a query gave for summaries. The stats wanted are in s0, s1, … */
export function asSummary(row: Record<string, unknown>, stats: string[]): Summary {
  return {
    meterId: Number(row.meterId),
    start: Number(row.startSec) * 1000,
    minutes: Number(row.minutes),
    samples: Number(row.samples),
    counters: parseJson(row.counters) ?? {},
    stats: Object.fromEntries(
      stats.flatMap((key, i) => {
        const spread = parseJson<Spread>(row[`s${i}`]);
        return spread ? [[key, spread]] : [];
      }),
    ),
  };
}

/** A row that a query gave for a bucket: the spread of each metric in v0_0 … */
export function asBucket(row: Record<string, unknown>, keys: string[], bucketSec: number): Bucket {
  const values = keys.map((key, i): [string, Spread | null] => {
    const [average, low, high] = [0, 1, 2].map((j) => row[`v${i}_${j}`]);
    return [key, average === null ? null : [Number(average), Number(low), Number(high)]];
  });
  return { start: Number(row.b) * bucketSec * 1000, values: Object.fromEntries(values), samples: Number(row.samples) };
}
