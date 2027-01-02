import { describe, expect, it, vi } from "vitest";
import type { DerivedDef } from "@contracts/profiles";
import type { Decoded } from "../telemetry/types";
import { addDerived, compiled } from "./derived";

const def = (key: string, formula: string, over: Partial<DerivedDef> = {}): DerivedDef => ({ key, label: key, unit: "", formula, ...over });
const worked = (sample: Partial<Decoded>, defs: DerivedDef[], dischargePositive: boolean | null = null): Decoded => {
  const decoded = { values: { ...sample.values }, rejected: { ...sample.rejected } };
  addDerived(decoded, compiled("X", defs, dischargePositive));
  return decoded;
};

describe("values that follow from others", () => {
  it("are added to what the device said, each after those it needs", () => {
    const defs = [def("powerKw", "u * i / 1000"), def("lossKw", "powerKw * 0.04")];
    expect(worked({ values: { u: 801.3, i: -25 } }, defs)).toEqual({ values: { u: 801.3, i: -25, powerKw: -20.0325, lossKw: -0.8013 }, rejected: {} });
    expect(Object.is(worked({ values: { u: 0, i: -25 } }, defs).values.powerKw, 0)).toBe(true); // not −0
  });

  it("do not take the place of what the device says itself", () => {
    expect(worked({ values: { u: 2, p: 9 } }, [def("p", "u * 2")]).values.p).toBe(9);
    expect(worked({ values: { u: 2 }, rejected: { p: ["range", 9000] } }, [def("p", "u * 2")])).toEqual({ values: { u: 2 }, rejected: { p: ["range", 9000] } });
  });

  it("are not worked out from a part of a sample", () => {
    expect(worked({ values: { u: 2 } }, [def("p", "u * i")])).toEqual({ values: { u: 2 }, rejected: {} });
  });

  it("are missing for a reason when something they need is", () => {
    const defs = [def("p", "u * i"), def("q", "p * 2")];
    expect(worked({ values: { u: 2 }, rejected: { i: ["none", null] } }, defs).rejected).toMatchObject({ p: ["none", null], q: ["none", null] });
    expect(worked({ values: { u: 2 }, rejected: { i: ["refused", null] } }, defs).rejected).toMatchObject({ p: ["refused", null], q: ["refused", null] });
    // What lies outside its limits is no reason to say the same of the sum.
    expect(worked({ values: { u: 2 }, rejected: { i: ["range", 7e6] } }, defs).rejected.p).toEqual(["none", null]);
    expect(worked({ values: { u: 2, i: 0 } }, [def("r", "u / i")]).rejected).toEqual({ r: ["none", null] });
  });

  it("have limits like all others", () => {
    const defs = [def("p", "u * 2", { min: 0, max: 10 })];
    expect(worked({ values: { u: 5 } }, defs).values.p).toBe(10);
    expect(worked({ values: { u: 6 } }, defs).rejected).toEqual({ p: ["range", 12] });
  });

  it("battery power comes out as the platform counts it, and what follows from it too", () => {
    const defs = [def("batteryPowerKw", "u * i / 1000", { min: -10, max: 50 }), def("twice", "batteryPowerKw * 2")];
    const sample = { values: { u: 1000, i: 20 } };
    expect(worked(sample, defs, null).values).toMatchObject({ batteryPowerKw: 20, twice: 40 });
    expect(worked(sample, defs, true).values).toMatchObject({ batteryPowerKw: 20, twice: 40 });
    // The device counts charging as positive, and so do the limits it was given.
    expect(worked(sample, defs, false).values).toMatchObject({ batteryPowerKw: -20, twice: -40 });
    expect(worked({ values: { u: 1000, i: 50 } }, defs, false).values.batteryPowerKw).toBe(-50);
    expect(worked({ values: { u: 1000, i: -11 } }, defs, false).rejected.batteryPowerKw).toEqual(["range", 11]);
  });

  it("are worked out without the one whose formula cannot be read", () => {
    const warned = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    expect(worked({ values: { u: 1 } }, [def("bad", "u +"), def("good", "u + 1")]).values).toEqual({ u: 1, good: 2 });
    expect(warned).toHaveBeenCalledWith("[profiles] X: bad is not worked out:", "Something is missing at the end of the formula");
    warned.mockRestore();
  });
});
