import { describe, expect, it } from "vitest";
import { encodeSetpoint } from "../control/encode";
import { limitChannel, powerChannel, standstillWrites, toLimitPct, turnedAround } from "./power";

const kw = (address: number, min: number, max: number, extra = {}) => ({ address, min, max, unit: "kW", ...extra });

describe("powerChannel", () => {
  it("uses one signed register for both directions", () => {
    const c = powerChannel({ activePowerSetpointKw: kw(1, -50, 50) })!;
    expect([c.minKw, c.maxKw]).toEqual([-50, 50]);
    expect(c.writes(-20)).toEqual([{ key: "activePowerSetpointKw", value: -20 }]);
    expect(c.writes(0)).toEqual([{ key: "activePowerSetpointKw", value: 0 }]);
  });

  it("never leaves the other direction running on a battery with two registers", () => {
    const c = powerChannel({ chargePowerKw: kw(1, 0, 40), dischargePowerKw: kw(2, 0, 60) })!;
    expect([c.minKw, c.maxKw]).toEqual([-40, 60]);
    expect(c.writes(30)).toEqual([
      { key: "chargePowerKw", value: 0 },
      { key: "dischargePowerKw", value: 30 },
    ]);
    expect(c.writes(-30)).toEqual([
      { key: "dischargePowerKw", value: 0 },
      { key: "chargePowerKw", value: 30 },
    ]);
    expect(c.writes(0)).toEqual([
      { key: "chargePowerKw", value: 0 },
      { key: "dischargePowerKw", value: 0 },
    ]);
  });

  it("does not invent a direction the register does not have", () => {
    const c = powerChannel({ activePowerKw: kw(1, 0, 250) })!;
    expect([c.minKw, c.maxKw]).toEqual([0, 250]);
    expect(powerChannel({ dischargePowerKw: kw(1, 0, 60) })!.minKw).toBe(0);
  });

  it("converts to watts when the register counts watts", () => {
    const c = powerChannel({ batteryPowerSetpointKw: { address: 1, min: -5000, max: 5000, unit: "W" } })!;
    expect([c.minKw, c.maxKw]).toEqual([-5, 5]);
    expect(c.writes(2.5)).toEqual([{ key: "batteryPowerSetpointKw", value: 2500 }]);
  });

  it("accepts an unknown name only when nothing else could be meant", () => {
    expect(powerChannel({ pcsCommand: kw(1, -10, 10) })!.maxKw).toBe(10);
    expect(powerChannel({ pcsCommand: kw(1, -10, 10), genCommand: kw(2, 0, 10) })).toBeNull();
    expect(powerChannel({ maxChargePowerKw: kw(1, 0, 10) })).toBeNull();
    expect(powerChannel({ overVoltageTrip: { address: 1, min: 0, max: 900, unit: "V" } })).toBeNull();
    // A register that cannot say "stop" is no way to run a battery.
    expect(powerChannel({ activePowerSetpointKw: kw(1, 5, 50) })).toBeNull();
  });
});

describe("turnedAround", () => {
  const writes = (map: Parameters<typeof powerChannel>[0], kw: number) =>
    powerChannel(map)!.writes(kw).map((w) => [map[w.key].address, encodeSetpoint(map[w.key], w.value).raw]);

  it("makes a signed register count the other way", () => {
    const map = { activePowerKw: { address: 7, min: -50, max: 50, scale: 10, unit: "kW" } };
    expect(writes(map, 20)).toEqual([[7, 200]]);
    expect(writes(turnedAround(map)!, 20)).toEqual([[7, -200]]);
    expect(turnedAround(turnedAround(map)!)).toEqual(map);
  });

  it("gives each of two registers the other's name", () => {
    const map = { chargePowerKw: { address: 1, min: 0, max: 40 }, dischargePowerKw: { address: 2, min: 0, max: 50 }, mode: { address: 9, min: 0, max: 3 } };
    const turned = turnedAround(map)!;
    expect(writes(turned, 20)).toEqual([[2, 0], [1, 20]]);
    expect(turned.mode).toBe(map.mode);
    expect(turnedAround({ dischargePowerKw: map.dischargePowerKw })).toEqual({ chargePowerKw: map.dischargePowerKw });
  });

  it("is nothing where the power cannot be set", () => {
    expect(turnedAround({ activePowerLimitPct: { address: 1, min: 0, max: 100, unit: "%" } })).toBeNull();
  });
});

describe("production limit", () => {
  const channel = limitChannel({ activePowerLimitPct: { address: 1, min: 0, max: 100, scale: 1 } })!;
  it("rounds down to what the register can express", () => {
    expect(toLimitPct(39.9, 100, channel)).toBe(39);
    expect(toLimitPct(40, 100, channel)).toBe(40);
    expect(toLimitPct(250, 100, channel)).toBe(100);
    expect(toLimitPct(-3, 100, channel)).toBe(0);
    const fine = limitChannel({ activePowerLimitPct: { address: 1, min: 0, max: 100, scale: 100 } })!;
    expect(toLimitPct(33.337, 100, fine)).toBe(33.33);
  });
});

describe("standstillWrites", () => {
  it("covers every register that keeps power flowing, and nothing else", () => {
    const writes = standstillWrites({
      operatingMode: { address: 9, min: 0, max: 3 },
      chargePowerKw: kw(1, 0, 40),
      dischargePowerKw: kw(2, 0, 60),
      activePowerLimitPct: { address: 3, min: 0, max: 100, unit: "%" },
      maxChargePowerKw: kw(5, 0, 40),
      powerFactor: { address: 6, min: -1, max: 1, scale: 1000 },
      minSocPercent: { address: 4, min: 0, max: 100, unit: "%" },
    });
    expect(writes).toEqual([
      { key: "chargePowerKw", value: 0 },
      { key: "dischargePowerKw", value: 0 },
      { key: "activePowerLimitPct", value: 0 },
    ]);
  });
});
