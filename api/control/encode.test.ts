import { describe, expect, it } from "vitest";
import { controllableProblem, decodeWords, encodeSetpoint, holdsSetpoint, type ControllableDef } from "./encode";

const def = (over: Partial<ControllableDef> = {}): ControllableDef => ({ address: 1, min: 0, max: 100, ...over });

describe("encodeSetpoint", () => {
  it("writes one register with fc6, signed when the range needs it", () => {
    expect(encodeSetpoint(def({ scale: 10 }), 12.3)).toEqual({ fc: 6, type: "u16", raw: 123, words: [123] });
    expect(encodeSetpoint(def({ min: -100, scale: 10 }), -12.3)).toEqual({ fc: 6, type: "i16", raw: -123, words: [0x10000 - 123] });
    expect(encodeSetpoint(def({ min: -100 }), 0).words).toEqual([0]); // not −0
  });

  it("turns the sign around for a register that counts charging as positive", () => {
    const d = def({ min: -50, max: 50, scale: -10 });
    expect(encodeSetpoint(d, 20)).toMatchObject({ type: "i16", raw: -200 });
    expect(encodeSetpoint(d, -20)).toMatchObject({ raw: 200 });
  });

  it("writes 32-bit values with fc16, in the word order of the device", () => {
    expect(encodeSetpoint(def({ type: "u32", max: 100_000 }), 70_000)).toEqual({ fc: 16, type: "u32", raw: 70_000, words: [1, 4464] });
    expect(encodeSetpoint(def({ type: "u32", max: 100_000, wordSwap: true }), 70_000).words).toEqual([4464, 1]);
    expect(encodeSetpoint(def({ type: "i32", min: -100 }), -1).words).toEqual([0xffff, 0xffff]);
    expect(encodeSetpoint(def({ type: "float32", min: -100 }), -2.5).words).toEqual([0xc020, 0]);
  });

  it("refuses what would be written wrongly", () => {
    expect(() => encodeSetpoint(def({ max: 100_000 }), 70_000)).toThrow("does not fit a u16 register");
    expect(() => encodeSetpoint(def({ type: "u16", min: -5 }), -1)).toThrow("does not fit a u16 register");
    expect(() => encodeSetpoint(def({ type: "float32", fc: 6 }), 1)).toThrow("needs fc16");
  });
});

describe("holdsSetpoint", () => {
  it("compares what the register means, not how it is written", () => {
    const f = def({ type: "float32", wordSwap: true });
    const want = encodeSetpoint(f, 33.3);
    expect(holdsSetpoint(f, want, want.words)).toBe(true);
    const near = Buffer.alloc(4);
    near.writeFloatBE(33.3001);
    expect(holdsSetpoint(f, want, [near.readUInt16BE(2), near.readUInt16BE(0)])).toBe(true);
    expect(holdsSetpoint(f, want, [0, 0])).toBe(false);
    expect(holdsSetpoint(def(), encodeSetpoint(def(), 40), [41])).toBe(false);
    expect(holdsSetpoint(f, want, [want.words[0]])).toBe(false);
  });

  it("reads back every type it writes", () => {
    for (const type of ["u16", "i16", "u32", "i32", "float32"] as const) {
      for (const wordSwap of [false, true]) {
        const d = def({ type, wordSwap, min: type.startsWith("u") ? 0 : -60 });
        for (const v of [d.min, 0, 1, 59]) expect(decodeWords(type, encodeSetpoint(d, v).words, wordSwap)).toBe(v);
      }
    }
  });
});

describe("controllableProblem", () => {
  it("finds declarations that could not be written over their whole range", () => {
    expect(controllableProblem(def())).toBeNull();
    expect(controllableProblem(def({ max: 7000, scale: 10 }))).toMatch(/70000 does not fit/);
    expect(controllableProblem(def({ min: 5, max: 5 }))).toMatch(/less than/);
    expect(controllableProblem(def({ scale: 0 }))).toMatch(/non-zero/);
  });
});
