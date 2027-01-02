// Where measurements are kept.
//
// Everything about devices, sites and people is in MySQL. What the devices
// measure goes through this interface, into one of two stores:
//
//   TELEMETRY_STORE=mysql      the same database (small fleets)
//   TELEMETRY_STORE=timescale  TimescaleDB (production, 500 gateways and more)
//
// A store keeps rows and hands them out. What they mean (energy, averages, days)
// is worked out in one place for both, see measured.ts.
import { METRIC_KEY_RE } from "@contracts/metric-names";
import type { Sample, Spread, Summary } from "./summary";

/** Why there is no value of a metric although the device answered: it says
 *  itself that it has none, the value is outside the limits in its profile, or
 *  it does not know the register. */
export type Reason = "none" | "range" | "refused";

/** What a device reported of itself: what can be used, and what cannot, with
 *  the value if there was one. */
export interface Decoded {
  /** Every metric that was decoded, see contracts/devices.ts. */
  values: Record<string, number>;
  rejected: Record<string, [reason: Reason, value: number | null]>;
}

/** It, at one moment, on its way in. */
export interface TelemetryRow {
  meterId: number;
  ts: Date;
  values: Decoded["values"];
  rejected?: Decoded["rejected"];
  /** Those of the values that are states and no amounts. */
  states?: string[];
  raw?: unknown;
}

/** A state of a device that was another one before. */
export interface StateChange {
  meterId: number;
  metric: string;
  /** Epoch ms of the first value that says so. */
  at: number;
  was: number;
  value: number;
}

/** One metric: the value and when it was taken. */
export interface Reading {
  value: number;
  /** Epoch ms. */
  at: number;
}

/** One metric of one device. */
export interface MetricOf {
  meterId: number;
  key: string;
}

/** A device's newest value of each metric. */
export type Readings = Record<string, Reading>;

/** What it could not say the last time, metric by metric. A value that came
 *  after that is among the readings, and nothing is here. */
export type Refusals = Record<string, { at: number; reason: Reason; value: number | null }>;

export interface Newest {
  readings: Readings;
  rejected: Refusals;
}

/** Some metrics over a time, of which there was at least one sample. */
export interface Bucket {
  /** Epoch ms, a multiple of the length asked for. */
  start: number;
  /** Null when no sample had the metric. */
  values: Record<string, Spread | null>;
  samples: number;
}

export interface Average {
  meterId: number;
  /** Epoch ms, a multiple of the length asked for. */
  start: number;
  value: number;
}

// Metric names become part of a query, where they cannot be parameters. This is
// what keeps anything else out; whoever takes names from outside checks as well.
export { METRIC_KEY_RE };

/** Metrics that have a column of their own beside the map of all. */
export const COLUMN_BACKED_METRICS: Readonly<Record<string, string>> = {
  voltageL1: "voltage_l1",
  voltageL2: "voltage_l2",
  voltageL3: "voltage_l3",
  currentL1: "current_l1",
  currentL2: "current_l2",
  currentL3: "current_l3",
  activePowerKw: "active_power_kw",
  reactivePowerKvar: "reactive_power_kvar",
  apparentPowerKva: "apparent_power_kva",
  powerFactor: "power_factor",
  frequencyHz: "frequency_hz",
  energyImportKwh: "energy_import_kwh",
  energyExportKwh: "energy_export_kwh",
  demandKw: "demand_kw",
};

/** Throw unless every one of them can go into a query. */
export function assertValidMetricKeys(keys: string[]): void {
  for (const k of keys) {
    if (!METRIC_KEY_RE.test(k)) {
      throw new Error(`invalid metric key ${JSON.stringify(k)} — keys must match ${METRIC_KEY_RE}`);
    }
  }
}

/** What is wanted of the summaries: the rest is not read. */
export interface Wanted {
  counters?: boolean;
  stats?: string[];
}

/** How far the samples are summarised, in epoch ms. */
export interface Progress {
  /** Null: everything there is, however old. */
  from: number | null;
  to: number;
}

/** A quarter that got samples after it may have been summarised. */
export interface LateNote {
  meterId: number;
  start: number;
  /** As it was read: it may have come again since. */
  times: number;
}

/** Whose samples may go. */
export interface Expired {
  /** These devices keep theirs for shorter, or longer, than the others. */
  groups: Array<{ meterIds: number[]; before: number }>;
  /** Everybody else. */
  before: number;
}

// Times are epoch ms; `from` is included and `to` is not.
export interface TelemetryStore {
  /** Samples, the newest values and the notes about late ones: all, or none.
   *  Returns the states that are not what they were, by what was the newest. */
  writeBatch(rows: TelemetryRow[]): Promise<StateChange[]>;

  /** The newest value of each metric, however old. */
  newest(meterIds: number[]): Promise<Map<number, Newest>>;
  /** Count these among them: they are stored, but were not noted. */
  noteNewest(rows: TelemetryRow[]): Promise<void>;
  /** Forget them: the device is another one now. */
  forgetNewest(meterIds: number[]): Promise<void>;
  /** In order of device and time. */
  samples(meterIds: number[], from: number, to: number): Promise<Sample[]>;
  /** Of each of these the last value before a moment, or the first from it on,
   *  where there is one within `withinMs`. */
  nearest(wanted: MetricOf[], side: "before" | "from", at: number, withinMs: number): Promise<Array<MetricOf & Reading>>;
  /** Straight from the samples, for times that are not made of quarters. Of a
   *  counter, the highest value it showed. */
  buckets(meterId: number, keys: string[], from: number, to: number, bucketSec: number): Promise<Bucket[]>;
  /** The average of one metric of each device in each bucket of `bucketSec`. */
  averages(meterIds: number[], key: string, from: number, to: number, bucketSec: number): Promise<Average[]>;
  /** When, since then, was this metric last something else than `value`? Null
   *  if it never was; a sample without the metric says nothing about it. */
  lastChangeSince(meterId: number, key: string, value: number, since: Date): Promise<Date | null>;
  /** The time of the oldest sample of each device that has any. */
  oldestSample(meterIds: number[]): Promise<Map<number, number>>;
  sampleCount(meterIds: number[], since: Date): Promise<number>;

  /** In order of device and time. */
  summaries(meterIds: number[], from: number, to: number, want: Wanted): Promise<Summary[]>;
  /** The averages of all these devices added up, by quarters. */
  sums(meterIds: number[], key: string, from: number, to: number): Promise<Map<number, number>>;
  /** For each device the last one before `from` and the first at or after `to`
   *  that have counters. */
  neighbours(meterIds: number[], from: number, to: number): Promise<Summary[]>;
  /** One that is there already is replaced, unless it was made from more
   *  samples: some of them may have been deleted since. `insteadOf` names
   *  hours that these take the place of. */
  saveSummaries(rows: Summary[], insteadOf?: Array<{ meterId: number; start: number }>): Promise<void>;
  progress(): Promise<Progress | null>;
  saveProgress(progress: Progress): Promise<void>;
  /** The oldest of them. */
  late(limit: number): Promise<LateNote[]>;
  /** They are done, except those that came again. */
  settled(notes: LateNote[]): Promise<void>;

  /** Delete samples, for about as long as allowed. Is there nothing left? */
  purge(expired: Expired, forMs: number): Promise<{ deleted: number; finished: boolean }>;
  /** Everything there is of these devices. The counts are for the record. */
  deleteMeterData(meterIds: number[]): Promise<{ raw: number; rollups: number }>;
  /** Every column of the samples, oldest first, a page at a time. */
  exportRaw(meterIds: number[], from: Date, to: Date, pageSize?: number): AsyncIterable<Record<string, unknown>[]>;
  /** By device and time. */
  exportSummaries(meterIds: number[], from: Date, to: Date, pageSize?: number): AsyncIterable<Record<string, unknown>[]>;

  /** Throws unless something can be written: tried, and taken back. */
  probe(): Promise<void>;
  close(): Promise<void>;
}
