// Values that a device does not report but that follow from what it does, by the
// formulas in its profile.
import { readFormula } from "@contracts/formula";
import type { DerivedDef } from "@contracts/profiles";
import type { Decoded } from "../telemetry/types";

export interface Derived extends DerivedDef {
  inputs: string[];
  of(values: Record<string, number>): number;
}

const turned = (v: number | undefined): number | undefined => (v === undefined ? undefined : -v);

/** Ready to be worked out. Battery power comes out as the platform counts it,
 *  + = discharge, however the device does (device_profiles.discharge_positive). */
export function compiled(model: string, defs: DerivedDef[], dischargePositive: boolean | null): Derived[] {
  return defs.flatMap((def): Derived[] => {
    try {
      const { inputs, of } = readFormula(def.formula);
      if (def.key !== "batteryPowerKw" || dischargePositive !== false) return [{ ...def, inputs, of }];
      return [{ ...def, min: turned(def.max), max: turned(def.min), inputs, of: (v) => -of(v) }];
    } catch (err) {
      // Saved ones have been read before. The others are still worked out.
      console.warn(`[profiles] ${model}: ${def.key} is not worked out:`, err instanceof Error ? err.message : err);
      return [];
    }
  });
}

/** Add what follows from the values of a sample, in the order of the profile:
 *  a formula may use one before it. What the device says itself counts. */
export function addDerived({ values, rejected }: Decoded, formulas: Derived[]): void {
  for (const { key, inputs, of, min, max } of formulas) {
    if (key in values || key in rejected) continue;
    const refused = inputs.find((input) => input in rejected);
    if (refused !== undefined) {
      rejected[key] = [rejected[refused][0] === "refused" ? "refused" : "none", null];
      continue;
    }
    // Not in this message: a module that reads its bus by itself sends one part
    // of the registers at a time.
    if (!inputs.every((input) => input in values)) continue;
    const value = Math.round(of(values) * 10_000) / 10_000 + 0; // no −0
    if (!Number.isFinite(value)) rejected[key] = ["none", null];
    else if (value < (min ?? -Infinity) || value > (max ?? Infinity)) rejected[key] = ["range", value];
    else values[key] = value;
  }
}
