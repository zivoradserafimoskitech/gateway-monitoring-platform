// What a profile says about its devices besides the registers: formulas, what
// the numbers of states mean, and whether all of it fits together.
import { describe, expect, it } from "vitest";
import { FormulaError, readFormula } from "@contracts/formula";
import type { RegisterDef } from "@contracts/modbus";
import { changedReadings, checkReads, inOrder, partFor, ProfileError, statesIn, type DerivedDef, type Reads, type StateDef } from "@contracts/profiles";
import { asStateList, readStateList } from "@contracts/state-list";

const value = (formula: string, values: Record<string, number> = {}) => readFormula(formula).of(values);
const problem = (formula: string): string => {
  try {
    readFormula(formula);
  } catch (err) {
    expect(err).toBeInstanceOf(FormulaError);
    return (err as Error).message;
  }
  return "none";
};

describe("a formula", () => {
  it("is worked out as people know it from school", () => {
    expect(value("2 + 3 * 4")).toBe(14);
    expect(value("(2 + 3) * 4")).toBe(20);
    expect(value("20 / 4 / 5")).toBe(1);
    expect(value("10 - 4 - 3")).toBe(3);
    expect(value("-2 ^ 2")).toBe(-4);
    expect(value("2 ^ 3 ^ 2")).toBe(512);
    expect(value("10 ^ -3 * 5")).toBe(0.005);
    expect(value("2 * -3")).toBe(-6);
    expect(value("+5 - -5")).toBe(10);
    expect(value(".5 + 1.5e2")).toBe(150.5);
  });

  it("takes its quantities by their keys, and says which it needs", () => {
    const power = readFormula("batteryVoltageV * batteryCurrentA / 1000 + batteryVoltageV * 0");
    expect(power.inputs).toEqual(["batteryVoltageV", "batteryCurrentA"]);
    expect(power.of({ batteryVoltageV: 800, batteryCurrentA: -25 })).toBe(-20);
    // With a power of ten in another register.
    expect(value("raw * 10 ^ sf / 1000", { raw: 12_345, sf: 1 })).toBe(123.45);
    expect(value("raw * 10 ^ sf", { raw: 12_345, sf: -2 })).toBeCloseTo(123.45, 10);
  });

  it("has a few functions", () => {
    expect(value("abs(-3) + min(4, 2, 9) + max(1, 7)")).toBe(12);
    // The state in the low byte, something else in the high one.
    expect(value("bits(x, 0, 8)", { x: 0x1203 })).toBe(3);
    expect(value("bits(x, 8, 8)", { x: 0x1203 })).toBe(0x12);
    expect([0, 1, 31].map((n) => value(`bit(x, ${n})`, { x: 0x8000_0001 }))).toEqual([1, 0, 1]);
    expect([0, 1, 2, 3].map((x) => value("pick(x, 0, 1, -1)", { x }))).toEqual([0, 1, -1, NaN]);
  });

  it("gives no number rather than a wrong one", () => {
    expect(value("1 / x", { x: 0 })).toBe(Infinity);
    expect(value("a + b", { a: 1 })).toBeNaN();
  });

  it("may be written as a text program likes it", () => {
    expect(value("3 × 4 ÷ 2 − 1 · 1")).toBe(5);
    expect(value("7 – 2")).toBe(5);
  });

  it("says what is wrong with it", () => {
    expect(problem("")).toBe("The formula is empty");
    expect(problem("  ")).toBe("The formula is empty");
    expect(problem("a * (b + c")).toBe("A bracket is not closed in the formula");
    expect(problem("a + ")).toBe("Something is missing at the end of the formula");
    expect(problem("a * * b")).toBe('"*" is not expected there in the formula');
    expect(problem("a b")).toBe('"b" is not expected there in the formula');
    expect(problem("a)")).toBe('")" is not expected there in the formula');
    expect(problem("1,5 * a")).toBe("In a formula decimals are written with a point");
    expect(problem("a = 3")).toBe('"=" does not belong in a formula');
    expect(problem("напон * 2")).toBe('"н" does not belong in a formula');
    expect(problem("sqrt(a)")).toBe('There is no function "sqrt" for formulas, only abs, min, max, bit, bits, pick');
    expect(problem("constructor(a)")).toMatch(/^There is no function "constructor"/);
    expect(problem("bits(a, 0)")).toBe('"bits" needs 3 value(s) in its brackets');
    expect(problem("a + ".repeat(80))).toBe("A formula has at most 300 characters");
  });

  it("cannot reach anything but its quantities", () => {
    // What every object has is no quantity of a device.
    expect(readFormula("toString").inputs).toEqual(["toString"]);
    expect(problem("a.b")).toBe('"." does not belong in a formula');
    expect(problem("a[0]")).toBe('"[" does not belong in a formula');
    expect(problem('"x"')).toBe('""" does not belong in a formula');
  });
});

const register = (key: string, over: Partial<RegisterDef> = {}): RegisterDef => ({ key, label: key, address: 0, functionCode: 3, type: "u16", scale: 1, unit: "", ...over });
const derived = (key: string, formula: string, over: Partial<DerivedDef> = {}): DerivedDef => ({ key, label: key, unit: "", formula, ...over });
const reads = (over: Partial<Reads> = {}): Reads => ({ registerMap: [register("a"), register("b")], derived: [], states: {}, ...over });

describe("a profile", () => {
  const refused = (over: Partial<Reads>): string => {
    try {
      checkReads(reads(over));
    } catch (err) {
      expect(err).toBeInstanceOf(ProfileError);
      return (err as Error).message;
    }
    return "none";
  };

  it("holds together", () => {
    expect(refused({ derived: [derived("c", "a + b"), derived("d", "c * 2")], states: { d: { texts: [{ code: 1, text: "On" }] } } })).toBe("none");
  });

  it("is refused with what does not fit", () => {
    expect(refused({ registerMap: [register("a b")] })).toMatch(/^"a b" cannot be the key of a quantity/);
    expect(refused({ registerMap: [register("a"), register("a")] })).toBe('"a" is there twice');
    expect(refused({ derived: [derived("a", "b")] })).toBe('"a" is there twice');
    expect(refused({ registerMap: [register("a", { min: 5, max: 1 })] })).toBe('"a": the lowest possible value is above the highest');
    // A formula uses what is before it: nothing goes round in circles.
    expect(refused({ derived: [derived("c", "d"), derived("d", "a")] })).toBe('"c": the formula needs "d", which is neither a register nor worked out before it');
    expect(refused({ derived: [derived("c", "c + 1")] })).toBe('"c": the formula needs "c", which is neither a register nor worked out before it');
    expect(refused({ derived: [derived("c", "a +")] })).toBe('"c": Something is missing at the end of the formula');
    expect(refused({ derived: [derived("batteryPowerKw", "a * b", { unit: "W" })] })).toBe('"batteryPowerKw" is always in kW: convert in the formula');
    expect(refused({ states: { z: { texts: [] } } })).toBe('States are described for "z", which the profile does not have');
    expect(refused({ registerMap: [register("a", { helper: true })], states: { a: { texts: [] } } })).toBe('States are described for "a", which the profile does not have');
    expect(refused({ states: { a: { texts: [{ code: 1.5, text: "x" }] } } })).toBe('"a": states are whole numbers');
    expect(refused({ states: { a: { bits: true, texts: [{ code: 32, text: "x" }] } } })).toBe('"a": bits are counted from 0 to 31');
    expect(refused({ states: { a: { texts: [{ code: 1, text: "x" }, { code: 1, text: "y" }] } } })).toBe('"a": 1 is there twice');
    expect(refused({ states: { a: { texts: [{ code: 1, text: " " }] } } })).toBe('"a": 1 has no text');
  });

  it("has its formulas in the order in which they can be worked out", () => {
    const order = (...defs: DerivedDef[]) => inOrder([register("a")], defs).map((d) => d.key);
    expect(order(derived("d", "c * 2"), derived("c", "a + 1"), derived("e", "a"))).toEqual(["c", "d", "e"]);
    // What cannot be is left for checkReads to say.
    expect(order(derived("x", "y"), derived("y", "x"), derived("e", "a"))).toEqual(["e", "x", "y"]);
    expect(order(derived("x", "a +"), derived("e", "a"))).toEqual(["e", "x"]);
  });

  it("knows what goes into a quantity", () => {
    const of = { registerMap: [register("u"), register("i"), register("t")], derived: [derived("p", "u * i"), derived("q", "p * 2"), derived("z", "t")] };
    const part = partFor("q", of);
    expect([...part.registerMap, ...part.derived].map((d) => d.key)).toEqual(["u", "i", "p", "q"]);
  });
});

describe("the readings that control depends on", () => {
  const before = {
    registerMap: [register("socPercent", { address: 10 }), register("u", { address: 20 }), register("i", { address: 21, type: "i16" }), register("t", { address: 30 })],
    derived: [derived("batteryPowerKw", "u * i / 1000", { unit: "kW" })],
  };
  const changed = (change: (key: string) => Partial<RegisterDef>, formula = "u * i / 1000") =>
    changedReadings(before, {
      registerMap: before.registerMap.map((r) => ({ ...r, ...change(r.key) })),
      derived: [derived("batteryPowerKw", formula, { unit: "kW" })],
    });

  it("are read in another way when their register, or one they are worked out from, is another", () => {
    expect(changed(() => ({}))).toEqual([]);
    expect(changed((key) => (key === "socPercent" ? { scale: 0.1 } : {}))).toEqual(["socPercent"]);
    expect(changed((key) => (key === "i" ? { address: 22 } : {}))).toEqual(["batteryPowerKw"]);
    expect(changed(() => ({}), "-u * i / 1000")).toEqual(["batteryPowerKw"]);
    expect(changed((key) => (key === "u" ? { noAddress: true } : {}))).toEqual(["batteryPowerKw"]);
    expect(changedReadings(before, { ...before, derived: [] })).toEqual(["batteryPowerKw"]);
  });

  it("are not when only what they are called is, or something else", () => {
    expect(changed((key) => ({ label: `${key}!`, min: 0, max: 9000 }))).toEqual([]);
    expect(changed((key) => (key === "t" ? { address: 99 } : {}))).toEqual([]);
    expect(changed(() => ({}), "u*i  /1000")).toEqual([]);
    expect(changedReadings(before, { ...before, registerMap: [...before.registerMap].reverse() })).toEqual([]);
  });
});

describe("what numbers of states mean", () => {
  const codes: StateDef = { texts: [{ code: 0, text: "Off" }, { code: 3, text: "Fault", level: "critical" }], others: "info" };
  const bits: StateDef = { bits: true, texts: [{ code: 0, text: "Door open", level: "warning" }, { code: 31, text: "Test" }] };

  it("is said for a number, and for each bit that is set", () => {
    expect(statesIn(codes, 0)).toEqual([{ code: 0, text: "Off" }]);
    expect(statesIn(codes, 3)).toEqual([{ code: 3, text: "Fault", level: "critical" }]);
    expect(statesIn(codes, 77)).toEqual([{ code: 77, text: null, level: "info" }]);
    expect(statesIn(bits, 0)).toEqual([]);
    expect(statesIn(bits, 2 ** 31 + 2 + 1)).toEqual([
      { code: 0, text: "Door open", level: "warning" },
      { code: 1, text: null },
      { code: 31, text: "Test" },
    ]);
  });

  it("is a list that can be read back", () => {
    expect(asStateList(codes)).toBe("0 Off\n3 Fault !!!\n* !");
    expect(asStateList(bits)).toBe("0 Door open !!\n31 Test");
    for (const def of [codes, bits, { texts: [] }, { bits: true, texts: [], others: "warning" } satisfies StateDef]) {
      expect(readStateList(asStateList(def), def.bits === true)).toEqual(def);
    }
  });

  it("is read as people write it", () => {
    const list = ["", " 1: Standby ", "0x10 = Running!", "-1 – Unknown", "2032 - No grid !!", "5\tTab ! ", "7, Comma", "* !!!", ""].join("\r\n");
    expect(readStateList(list, false)).toEqual({
      texts: [
        { code: 1, text: "Standby" },
        { code: 16, text: "Running!" }, // no mark: it belongs to the word
        { code: -1, text: "Unknown" },
        { code: 2032, text: "No grid", level: "warning" },
        { code: 5, text: "Tab", level: "info" },
        { code: 7, text: "Comma" },
      ],
      others: "critical",
    });
    expect(() => readStateList("1 On\nOff", false)).toThrow("Line 2 does not begin with a number: Off");
  });
});
