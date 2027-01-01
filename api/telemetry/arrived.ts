// What a batch of samples changes besides adding them: the same for both stores.
import { quarterOf, QUARTER_MS, type Spread, type Summary } from "./summary";
import { parseJson } from "../queries/json";
import type { Bucket, Readings, TelemetryRow } from "./types";

/** A quarter is summarised some time after it is over (upkeep.ts). What comes
 *  later than this may be too late for that, and is noted. */
export const LATE_MS = 60_000;

/** Clocks of two replicas differ a little. A value from further ahead than that
 *  is not news, and must not stand in the way of the next one. */
export const CLOCK_SKEW_MS = 5_000;

/** A metric that has been silent for this long while others came is no longer
 *  one of the device: its profile was changed. */
const GONE_MS = 7 * 86_400_000;

/** The quarters these samples belong to that may be summarised already. */
export function lateQuarters(rows: TelemetryRow[], now = Date.now()): Array<{ meterId: number; start: number }> {
  const found = new Map<string, { meterId: number; start: number }>();
  for (const { meterId, ts } of rows) {
    const start = quarterOf(ts.getTime());
    if (start + QUARTER_MS + LATE_MS <= now) found.set(`${meterId}/${start}`, { meterId, start });
  }
  // In one order, so that two replicas do not wait for each other.
  return [...found.values()].sort((a, b) => a.meterId - b.meterId || a.start - b.start);
}

/** Readings as they are stored: { metric: [value, epoch ms] }. */
export type StoredReadings = Record<string, [value: number, at: number]>;

export const asReadings = (stored: unknown): Readings =>
  Object.fromEntries(Object.entries(parseJson<StoredReadings>(stored) ?? {}).map(([key, [value, at]]) => [key, { value, at }]));

/** The readings of each device after these samples, where they change any. */
export function updatedReadings(stored: Map<number, unknown>, rows: TelemetryRow[], now = Date.now()): Array<{ meterId: number; readings: StoredReadings }> {
  const changed = new Map<number, StoredReadings>();
  for (const { meterId, ts, values } of rows) {
    const at = ts.getTime();
    if (at > now + CLOCK_SKEW_MS) continue;
    let readings = changed.get(meterId);
    if (!readings) changed.set(meterId, (readings = { ...parseJson<StoredReadings>(stored.get(meterId)) }));
    for (const [key, value] of Object.entries(values)) {
      if (typeof value !== "number" || !Number.isFinite(value)) continue;
      if (!readings[key] || readings[key][1] <= at) readings[key] = [value, at];
    }
  }
  return [...changed]
    .filter(([, readings]) => Object.keys(readings).length > 0)
    .sort(([a], [b]) => a - b)
    .map(([meterId, readings]) => {
      const newest = Math.max(...Object.values(readings).map(([, at]) => at));
      return { meterId, readings: Object.fromEntries(Object.entries(readings).filter(([, [, at]]) => at > newest - GONE_MS)) };
    });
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
