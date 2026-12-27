// Wave 5 / T3: unit tests for the PURE bench-verification logic —
// read-verification flag heuristics and who needs the direction test.
import { test } from "vitest";
import assert from "node:assert/strict";
import { computeReadFlags, nameplateAbsMax, needsSignTest } from "./verify";

const POWER_SETPOINT = { activePowerSetpointKw: { address: 13051, min: -100, max: 100, scale: 10, unit: "kW" } };

// ─── computeReadFlags ───────────────────────────────────────────────────────

test("flags: value inside declared min/max → no out_of_range", () => {
  assert.deepEqual(computeReadFlags({ key: "socPercent", unit: "%", min: 0, max: 100, value: 55 }), []);
});

test("flags: value outside declared min/max → out_of_range", () => {
  assert.deepEqual(computeReadFlags({ key: "cellTempMaxC", unit: "C", min: -20, max: 60, value: 75 }), ["out_of_range"]);
  assert.deepEqual(computeReadFlags({ key: "cellTempMaxC", unit: "C", min: -20, max: 60, value: -30 }), ["out_of_range"]);
});

test("flags: socPercent > 100 → implausible_soc (+ out_of_range when bounds declared)", () => {
  const flags = computeReadFlags({ key: "socPercent", unit: "%", min: 0, max: 100, value: 6553.5 });
  assert.ok(flags.includes("implausible_soc"));
  assert.ok(flags.includes("out_of_range"));
  // negative SoC is equally impossible
  assert.ok(computeReadFlags({ key: "socPercent", value: -3 }).includes("implausible_soc"));
});

test("flags: voltage-ish key > 1000 → implausible_voltage", () => {
  assert.ok(computeReadFlags({ key: "dcVoltage", unit: "V", value: 6553 }).includes("implausible_voltage"));
  assert.ok(computeReadFlags({ key: "voltageL1", value: 1200 }).includes("implausible_voltage"));
  assert.deepEqual(computeReadFlags({ key: "voltageL1", unit: "V", value: 400 }), []);
  // a temperature with a V-shaped key name must not be flagged
  assert.deepEqual(computeReadFlags({ key: "socPercent", unit: "%", value: 1200 }).filter((f) => f === "implausible_voltage"), []);
});

test("flags: power beyond declared nameplate → beyond_nameplate", () => {
  const nameplate = nameplateAbsMax(POWER_SETPOINT);
  assert.equal(nameplate, 100);
  assert.ok(computeReadFlags({ key: "batteryPowerKw", unit: "kW", value: 150 }, nameplate).includes("beyond_nameplate"));
  assert.deepEqual(computeReadFlags({ key: "batteryPowerKw", unit: "kW", value: -100 }, nameplate), []);
  // no nameplate declared → heuristic stays silent
  assert.deepEqual(computeReadFlags({ key: "batteryPowerKw", unit: "kW", value: 9999 }, undefined), []);
});

test("flags: failed read (no value) → no flags", () => {
  assert.deepEqual(computeReadFlags({ key: "socPercent", min: 0, max: 100 }), []);
});

// ─── nameplateAbsMax / needsSignTest ────────────────────────────────────────

test("nameplateAbsMax: what the device can be told, not what merely bounds it", () => {
  assert.equal(nameplateAbsMax({ modeRegister: { address: 1, min: 0, max: 3 } }), undefined);
  assert.equal(nameplateAbsMax({ activePowerLimitPct: { address: 1, min: 0, max: 100, unit: "%" } }), undefined);
  assert.equal(
    nameplateAbsMax({
      chargeLimitKw: { address: 1, min: 0, max: 150, unit: "kW" },
      activePowerSetpointKw: { address: 2, min: -100, max: 80, unit: "kW" },
    }),
    100,
  );
});

test("needsSignTest: batteries whose power can be set", () => {
  assert.equal(needsSignTest("bess", POWER_SETPOINT), true);
  assert.equal(needsSignTest("inverter", POWER_SETPOINT), false);
  assert.equal(needsSignTest("bess", { modeRegister: { address: 1, min: 0, max: 3 } }), false);
  assert.equal(needsSignTest("bess", null), false);
});
