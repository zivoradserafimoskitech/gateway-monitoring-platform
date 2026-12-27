// Wave 5 / T3: bench verification workflow — PURE logic.
//
// What the guided wizard (Settings → Device profiles → Verify) and the
// profiles.verify* endpoints need that does NOT touch the bus or the DB:
// plausibility flags for live values (declared min/max violations and
// scaling-error smells: SoC > 100 %, voltage > 1000 V, power beyond the
// nameplate), and which profiles need their direction tried.
//
// Sign convention (step 2) is THE safety-critical record: vendors disagree
// whether batteryPowerKw reads positive or negative while discharging, and
// getting it backwards means the optimiser charges at the evening peak while
// believing it is discharging — plausible on every dashboard, and expensive.

import type { ControllableMap } from "../control/encode";
import { powerChannel } from "../ems/power";

export type VerifyFlag = "out_of_range" | "implausible_soc" | "implausible_voltage" | "beyond_nameplate";

/** One live-decoded register value, with the declared bounds from the map. */
export interface VerifyReadRow {
  key: string;
  unit?: string;
  /** Declared plausibility bounds on the SCALED value (from registerMap / CSV min/max). */
  min?: number;
  max?: number;
  /** Scaled live value (raw × scale + offset); undefined when the read failed. */
  value?: number;
}

const isSocKey = (key: string): boolean => /soc/i.test(key) && /percent|pct|%/i.test(key);
const isVoltageKey = (key: string, unit?: string): boolean => /volt/i.test(key) || unit === "V";
const isPowerKey = (key: string, unit?: string): boolean => /power/i.test(key) || unit === "kW" || unit === "W";

/** The greatest power the device can be told, kW; undefined when none. */
export function nameplateAbsMax(controllable: ControllableMap | null | undefined): number | undefined {
  const channel = powerChannel(controllable ?? {});
  return channel ? Math.max(-channel.minKw, channel.maxKw) : undefined;
}

/** A battery whose power is set by the platform MUST have its direction tried
 *  before the profile can become bench_verified. */
export function needsSignTest(deviceType: string, controllable: ControllableMap | null | undefined): boolean {
  return deviceType === "bess" && powerChannel(controllable ?? {}) !== null;
}

/**
 * Plausibility flags for one live value. Pure heuristic — a flag means
 * "operator, look at this", not "the map is wrong".
 */
export function computeReadFlags(row: VerifyReadRow, nameplate?: number): VerifyFlag[] {
  const flags: VerifyFlag[] = [];
  const v = row.value;
  if (v === undefined || !Number.isFinite(v)) return flags;
  if ((row.min !== undefined && v < row.min) || (row.max !== undefined && v > row.max)) {
    flags.push("out_of_range");
  }
  if (isSocKey(row.key) && (v > 100 || v < 0)) flags.push("implausible_soc");
  if (isVoltageKey(row.key, row.unit) && Math.abs(v) > 1000) flags.push("implausible_voltage");
  if (isPowerKey(row.key, row.unit) && nameplate !== undefined && Math.abs(v) > nameplate) {
    flags.push("beyond_nameplate");
  }
  return flags;
}
