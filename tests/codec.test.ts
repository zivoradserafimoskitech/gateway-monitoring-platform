// Unit tests for the Modbus codec extensions (v3) and pure helpers (v5).
import { test } from "vitest";
import assert from "node:assert/strict";
import { shiftedAddress, type RegisterDef } from "../contracts/modbus";
import { inPlatformSign, decodeRegisters } from "../api/modbus";

test("shiftedAddress: no stride → unchanged", () => {
  const def: RegisterDef = { key: "socPercent", label: "SOC", address: 105, functionCode: 4, type: "u16", scale: 1, unit: "" };
  assert.equal(shiftedAddress(def, 1), 105);
  assert.equal(shiftedAddress(def, 7), 105);
});

test("shiftedAddress: stride applies only at/after firstUnit", () => {
  const def: RegisterDef = {
    key: "socPercent",
    label: "SOC",
    address: 105,
    functionCode: 4,
    type: "u16",
    scale: 1,
    unit: "",
    addressStride: { firstUnit: 2, stride: 3000 },
  };
  assert.equal(shiftedAddress(def, 1), 105); // before firstUnit: untouched
  assert.equal(shiftedAddress(def, 2), 105); // first string: base
  assert.equal(shiftedAddress(def, 3), 3105); // second string: +3000
  assert.equal(shiftedAddress(def, 21), 57105); // 20th string: +19*3000
});

test("decodeRegisters: offset (biased register) applied after scale", () => {
  // ESMU stack current: 0.1 A/bit with -1600 A bias
  const defs: RegisterDef[] = [
    { key: "batteryCurrentA", label: "I", address: 10, functionCode: 4, type: "u16", scale: 0.1, offset: -1600, unit: "A" },
  ];
  const buf = Buffer.alloc(24);
  buf.writeUInt16BE(18960, 20); // raw 18960 → 1896 - 1600 = 296 A
  const { values } = decodeRegisters(defs, buf, 0);
  assert.ok(Math.abs(values.batteryCurrentA - 296) < 1e-9);
});

test("decodeRegisters: out-of-bounds values are rejected, not emitted", () => {
  // Wave 4 / C30 T3: a mis-scaled/misaligned register must land in `rejected`
  // (counted via telemetry_values_rejected_total) and never in `values`.
  const defs: RegisterDef[] = [
    { key: "socPercent", label: "SOC", address: 0, functionCode: 4, type: "u16", scale: 1, unit: "%", min: 0, max: 100 },
    { key: "frequencyHz", label: "F", address: 1, functionCode: 4, type: "u16", scale: 0.1, unit: "Hz", min: 40, max: 70 },
  ];
  const buf = Buffer.alloc(4);
  buf.writeUInt16BE(3200, 0); // 3200 % SoC — impossible
  buf.writeUInt16BE(500, 2); // 50.0 Hz — fine
  const { values, rejected } = decodeRegisters(defs, buf, 0);
  assert.equal(values.socPercent, undefined);
  assert.equal(values.frequencyHz, 50);
  assert.deepEqual(rejected, [{ key: "socPercent", value: 3200 }]);
});

test("decodeRegisters: u32 is high-word first", () => {
  const defs: RegisterDef[] = [
    { key: "energyTotalKwh", label: "E", address: 4, functionCode: 4, type: "u32", scale: 0.1, unit: "kWh" },
  ];
  const buf = Buffer.alloc(12);
  buf.writeUInt16BE(0x0001, 8); // high word
  buf.writeUInt16BE(0x0000, 10); // low word → 65536 * 0.1 = 6553.6
  const { values } = decodeRegisters(defs, buf, 0);
  assert.ok(Math.abs(values.energyTotalKwh - 6553.6) < 1e-9);
});

test("inPlatformSign: a battery that counts charging as positive is turned as it is read", () => {
  const map = [
    { key: "batteryPowerKw", label: "P", address: 0, functionCode: 3 as const, type: "i16" as const, scale: 0.1, offset: 1, min: -50, max: 20, unit: "kW" },
    { key: "socPercent", label: "SoC", address: 1, functionCode: 3 as const, type: "u16" as const, scale: 1, unit: "%" },
  ];
  const read = (raw: number, dischargePositive: boolean | null): Record<string, number> => {
    const buf = Buffer.alloc(4);
    buf.writeInt16BE(raw, 0);
    buf.writeUInt16BE(55, 2);
    const { values, rejected } = decodeRegisters(inPlatformSign(map, dischargePositive), buf, 0);
    return { ...values, rejected: rejected.length };
  };
  for (const known of [true, null]) assert.deepEqual(read(-300, known), { batteryPowerKw: -29, socPercent: 55, rejected: 0 });
  assert.deepEqual(read(-300, false), { batteryPowerKw: 29, socPercent: 55, rejected: 0 });
  assert.ok(Object.is(read(-10, false).batteryPowerKw, 0)); // never −0
  // The plausible range turns with it: 25 kW of charging is still too much.
  assert.deepEqual(read(240, false), { socPercent: 55, rejected: 1 });
  assert.deepEqual(read(-500, false), { batteryPowerKw: 49, socPercent: 55, rejected: 0 });
});
