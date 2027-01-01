// A quarter of an hour of one device, in one row.
//
// Samples are kept for as long as TELEMETRY_RAW_DAYS says, these for good, and
// everything that looks back further than a few hours is made from them. Fifteen
// minutes is what energy is settled by, and every time zone begins its days on
// one of these quarters.
import { isEnergyCounter } from "@contracts/devices";
import { telling, type CounterReading } from "./energy";

export const QUARTER_MIN = 15;
export const QUARTER_MS = QUARTER_MIN * 60_000;
export const quarterOf = (ms: number): number => Math.floor(ms / QUARTER_MS) * QUARTER_MS;

/** What a device reported at one moment. */
export interface Sample {
  meterId: number;
  /** Epoch ms. */
  at: number;
  values: Record<string, number>;
}

/** Average, lowest and highest. The last two are not known for hours that were
 *  summarised before there were quarters. */
export type Spread = [average: number, lowest: number | null, highest: number | null];

export interface Summary {
  meterId: number;
  /** Epoch ms. */
  start: number;
  /** 15, or 60 for hours that were summarised before there were quarters. */
  minutes: number;
  samples: number;
  /** Counters of energy: the readings that matter, in seconds after the start. */
  counters: Record<string, Array<[second: number, value: number]>>;
  /** Everything else that was measured. */
  stats: Record<string, Spread>;
}

/** Enough digits for any instrument, without the noise of adding up. */
const round = (x: number): number => Number(x.toPrecision(9));

/** The quarters of these samples, which are in order of device and time. */
export function summarise(samples: Iterable<Sample>): Summary[] {
  const out: Summary[] = [];
  let open: { summary: Summary; counters: Map<string, CounterReading[]>; sums: Map<string, { n: number; sum: number; min: number; max: number }> } | null = null;
  const close = () => {
    if (!open) return;
    const { summary, counters, sums } = open;
    for (const [key, readings] of counters) summary.counters[key] = telling(readings).map((r) => [Math.round((r.at - summary.start) / 1000), r.value]);
    for (const [key, s] of sums) summary.stats[key] = [round(s.sum / s.n), s.min, s.max];
    out.push(summary);
  };
  for (const { meterId, at, values } of samples) {
    const start = quarterOf(at);
    if (!open || open.summary.meterId !== meterId || open.summary.start !== start) {
      close();
      open = { summary: { meterId, start, minutes: QUARTER_MIN, samples: 0, counters: {}, stats: {} }, counters: new Map(), sums: new Map() };
    }
    open.summary.samples++;
    for (const [key, value] of Object.entries(values)) {
      if (typeof value !== "number" || !Number.isFinite(value)) continue;
      if (isEnergyCounter(key)) {
        const readings = open.counters.get(key);
        if (readings) readings.push({ at, value });
        else open.counters.set(key, [{ at, value }]);
        continue;
      }
      const s = open.sums.get(key);
      if (!s) open.sums.set(key, { n: 1, sum: value, min: value, max: value });
      else {
        s.n++;
        s.sum += value;
        if (value < s.min) s.min = value;
        if (value > s.max) s.max = value;
      }
    }
  }
  close();
  return out;
}

/** The readings of a counter that these summaries of one device hold. */
export function readingsOf(summaries: Summary[], counter: string): CounterReading[] {
  return summaries.flatMap((s) => (s.counters[counter] ?? []).map(([second, value]) => ({ at: s.start + second * 1000, value })));
}
