// What is understood of the JSON that gateways send, in all its shapes.
import { describe, expect, it } from "vitest";
import type { RegisterDef } from "@contracts/modbus";
import { decodeJson, readingsIn, type How } from "./json";

const T = Date.parse("2026-11-03T10:00:00Z");

describe("the devices in a message", () => {
  it("are found in the format of the platform", () => {
    const message = {
      v: 1,
      ts: "2026-11-03T10:00:05Z",
      devices: [
        { address: 1, model: "PEM3000", values: { activePowerKw: 12.5 } },
        { address: 2, ts: T, values: { socPercent: 80 } },
      ],
    };
    expect(readingsIn(message)).toEqual([
      { address: 1, model: "PEM3000", at: T + 5000, ready: true, data: { activePowerKw: 12.5 } },
      { address: 2, at: T, ready: true, data: { socPercent: 80 } },
    ]);
  });

  it("are found in what other gateways send", () => {
    const P = { P: 1.5 };
    const one = { address: 3, at: null, ready: false, data: P };
    expect(readingsIn({ addr: 3, data: P })).toEqual([one]);
    expect(readingsIn({ slave: "3", values: P })).toEqual([one]);
    expect(readingsIn([{ id: 3, data: P }, { id: 4, data: P }])).toEqual([one, { ...one, address: 4 }]);
    expect(readingsIn({ "3": P, "4": P, uptime: 5 })).toEqual([one, { ...one, address: 4 }]);
    expect(readingsIn({ time: "2026-11-03 10:00:00", data: [{ addr: 3, sn: "SEM3250", data: P }] })).toEqual([{ ...one, model: "SEM3250", at: T }]);
    // The values beside the address.
    expect(readingsIn({ addr: 3, P: 1.5 })).toEqual([{ ...one, data: { addr: 3, P: 1.5 } }]);
  });

  it("have a time for each sample that was kept while there was no connection", () => {
    const samples = [0, 60, 120].map((s) => ({ ts: T / 1000 + s, values: { P: s } }));
    expect(readingsIn({ addr: 1, ts: T / 1000 + 200, data: [...samples, { P: 200 }] }).map((r) => [r.at! - T, r.data])).toEqual([
      [0, { P: 0 }],
      [60_000, { P: 60 }],
      [120_000, { P: 120 }],
      [200_000, { P: 200 }],
    ]);
  });

  it("are none when it is about something else", () => {
    const P = { P: 1 };
    for (const message of [null, 5, "online", {}, { status: "online", rssi: -71 }, [], [1, null], { addr: 300, data: P }, { addr: 1.5, data: P }, { addr: "", data: P }, { addr: 1, data: [null, 7] }, { v: 1, devices: {} }]) {
      expect(readingsIn(message), JSON.stringify(message)).toEqual([]);
    }
  });
});

describe("what a device says", () => {
  const register = (key: string, unit = "", over: Partial<RegisterDef> = {}): RegisterDef => ({ key, label: key, address: 0, functionCode: 3, type: "u16", scale: 1, unit, ...over });
  const how = (...registers: RegisterDef[]): How => ({ registers, chargePositive: false });
  const values = (data: Record<string, unknown>, by?: How) => decodeJson({ data, ready: false }, by).values;

  it("is understood by the usual names of what a meter measures", () => {
    expect(values({ U1: "231.5", Ib: 4, P: 7.5, pf: 0.98, freq: 50.01, EPI: 1000 })).toEqual({
      voltageL1: 231.5, currentL2: 4, activePowerKw: 7.5, powerFactor: 0.98, frequencyHz: 50.01, energyImportKwh: 1000,
    });
    // By its full name before any other.
    expect(values({ P: 7.5, activePowerKw: 9 })).toEqual({ activePowerKw: 9 });
    expect(values({ activePowerKw: "", P: 7.5 })).toEqual({ activePowerKw: 7.5 });
  });

  it("is taken by the names in the profile, and nothing else is", () => {
    const by = how(register("socPercent", "%"), register("breakerStatus"));
    expect(values({ socPercent: 87.5, breakerStatus: true, somethingElse: 1 }, by)).toEqual({ socPercent: 87.5, breakerStatus: 1 });
  });

  it("is in the unit that the profile says, and in kW when it says nothing", () => {
    expect(values({ activePowerKw: 800 }, how(register("activePowerKw", "W")))).toEqual({ activePowerKw: 0.8 });
    expect(values({ activePowerKw: 6000 }, how(register("activePowerKw", "kW")))).toEqual({ activePowerKw: 6000 });
    // How large it is tells nothing: 4,900 W and 5,100 W are not 4,900 kW and 5.1 kW.
    expect(values({ P: 4900 })).toEqual({ activePowerKw: 4900 });
    expect(values({ P: 5100 })).toEqual({ activePowerKw: 5100 });
    const inW = how(register("dcPowerKw", "W"), register("batteryPowerKw", "W"), register("chargeEnergyTotalKwh", "Wh"), register("frequencyHz", "Hz"));
    expect(values({ dcPowerKw: 42_300, batteryPowerKw: -2600, chargeEnergyTotalKwh: 987_654, frequencyHz: 50 }, inW)).toEqual({
      dcPowerKw: 42.3, batteryPowerKw: -2.6, chargeEnergyTotalKwh: 987.654, frequencyHz: 50,
    });
  });

  it("counts the power of a battery as the platform does", () => {
    const by = { ...how(register("batteryPowerKw", "W", { min: -50, max: 20 })), chargePositive: true };
    expect(decodeJson({ data: { batteryPowerKw: 30_000 }, ready: false }, by)).toEqual({ values: { batteryPowerKw: -30 }, rejected: {} });
    expect(decodeJson({ data: { batteryPowerKw: -30_000 }, ready: false }, by)).toEqual({ values: {}, rejected: { batteryPowerKw: ["range", 30] } });
    expect(Object.is(values({ batteryPowerKw: 0 }, by).batteryPowerKw, 0)).toBe(true); // not −0
    // Who sends the format of the platform has done all that.
    expect(decodeJson({ data: { batteryPowerKw: -30 }, ready: true }, by)).toEqual({ values: { batteryPowerKw: -30 }, rejected: {} });
  });

  it("is no zero where there is nothing, and is not taken beyond its limits", () => {
    const by = how(register("socPercent", "%", { min: 0, max: 100 }), register("sohPercent", "%"), register("faultCode"));
    expect(decodeJson({ data: { socPercent: 101, sohPercent: "", faultCode: null, U1: "", P: {} }, ready: false }, by)).toEqual({
      values: {},
      rejected: { socPercent: ["range", 101], sohPercent: ["none", null], faultCode: ["none", null] },
    });
    expect(values({ U1: " ", U2: "n/a", U3: NaN, I1: Infinity, I2: [1] })).toEqual({});
  });
});
