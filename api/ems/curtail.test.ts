// The export limit in a closed loop: simulated inverters under changing sun,
// measured by a grid meter that reports late.
import { describe, expect, it } from "vitest";
import { decideCeilings, heldBackKw, type CurtailAsset, type CurtailInput } from "./curtail";

const channel = { minPct: 0, maxPct: 100, stepPct: 1 };
const SETTLE_MS = 10_000;

interface Plant {
  id: number;
  ratedKw: number;
  priority: number;
  /** Fraction of rated power the sun allows. */
  sun: (t: number) => number;
  /** Ignores its limit register. */
  deaf?: boolean;
  /** Its telemetry stops at this time. */
  silentFrom?: number;
}

function simulate(o: {
  seconds: number;
  load: (t: number) => number;
  plants: Plant[];
  maxExportKw: number;
  deadbandKw?: number;
  maxStepKw?: number;
  meterDead?: (t: number) => boolean;
  battery?: (t: number) => number;
}) {
  const real = new Map(o.plants.map((p) => [p.id, { ceiling: 1, target: 1, since: -99 }]));
  const state = new Map<number, { pct: number; changedAt: number }>();
  const samples = new Map<number, { value: number; at: number }>();
  let pcc: { value: number; at: number } | null = null;
  const exportKw: number[] = [];
  const produced: number[] = [];
  const writes: Array<{ t: number; id: number; pct: number }> = [];
  for (let t = 0; t < o.seconds; t++) {
    const output = new Map(
      o.plants.map((p) => {
        const r = real.get(p.id)!;
        if (t - r.since >= 2) r.ceiling = p.deaf ? 1 : r.target;
        return [p.id, p.ratedKw * Math.min(p.sun(t), r.ceiling)];
      }),
    );
    const pv = [...output.values()].reduce((a, b) => a + b, 0);
    const battery = o.battery?.(t) ?? 0;
    const grid = o.load(t) - pv - battery;
    exportKw.push(-grid);
    produced.push(pv);
    if (t % 15 === 0) {
      if (!o.meterDead?.(t)) pcc = { value: grid, at: t * 1000 };
      for (const p of o.plants) if (t < (p.silentFrom ?? Infinity)) samples.set(p.id, { value: output.get(p.id)!, at: t * 1000 });
    }
    if (t % 30 !== 17) continue;
    const recent = <T extends { at: number }>(r: T | null | undefined) => (r && t * 1000 - r.at <= 120_000 ? r : null);
    const { ceilings } = decideCeilings({
      pcc: recent(pcc),
      maxExportKw: o.maxExportKw,
      deadbandKw: o.deadbandKw ?? 5,
      maxStepKw: o.maxStepKw ?? 1000,
      assets: o.plants.map((p) => ({
        meterId: p.id,
        priority: p.priority,
        ratedKw: p.ratedKw,
        channel,
        output: recent(samples.get(p.id)),
        ceiling: state.get(p.id) ?? null,
        failing: false,
        reachable: true,
      })),
      batteryChangeKw: 0,
      lastChange: Math.max(0, ...[...state.values()].map((s) => s.changedAt)),
      settleMs: SETTLE_MS,
    });
    for (const p of o.plants) {
      const want = ceilings.get(p.id);
      const have = state.get(p.id)?.pct;
      if (want === have) continue;
      writes.push({ t, id: p.id, pct: want ?? 100 });
      Object.assign(real.get(p.id)!, { target: (want ?? 100) / 100, since: t });
      if (want === undefined) state.delete(p.id);
      else state.set(p.id, { pct: want, changedAt: t * 1000 });
    }
  }
  return { exportKw, produced, writes, state };
}
const max = (xs: number[], from = 0, to = xs.length) => Math.max(...xs.slice(from, to));
const min = (xs: number[], from = 0, to = xs.length) => Math.min(...xs.slice(from, to));
const plant = (over: Partial<Plant> = {}): Plant => ({ id: 1, ratedKw: 100, priority: 1, sun: () => 1, ...over });

describe("export limit", () => {
  it("holds zero export while the panels give far less than their rating", () => {
    // 40 kW from 100 kW of panels, 10 kW of load: a ceiling worked out from
    // the rating (60 %) would change nothing at all.
    const r = simulate({ seconds: 1200, load: () => 10, plants: [plant({ sun: () => 0.4 })], maxExportKw: 0 });
    expect(max(r.exportKw, 120)).toBeLessThanOrEqual(0);
    expect(min(r.exportKw, 120)).toBeGreaterThan(-6); // and no more is given up than needed
    expect(r.writes.length).toBeLessThanOrEqual(2);
  });

  it("never touches an inverter while the site is inside its limit", () => {
    const r = simulate({ seconds: 1200, load: () => 30, plants: [plant()], maxExportKw: 80 });
    expect(r.writes).toEqual([]);
  });

  it("gives production back as the load rises, and all of it in the end", () => {
    const load = (t: number) => (t < 900 ? 10 : t < 1800 ? 60 : 200);
    const r = simulate({ seconds: 2700, load, plants: [plant()], maxExportKw: 0 });
    expect(max(r.exportKw, 120)).toBeLessThanOrEqual(0);
    expect(min(r.produced, 1100, 1800)).toBeGreaterThan(53);
    expect(r.produced.at(-1)).toBe(100);
    expect(r.state.size).toBe(0);
  });

  it("follows the load down without hunting", () => {
    const load = (t: number) => (t < 600 ? 90 : 40);
    const r = simulate({ seconds: 2400, load, plants: [plant()], maxExportKw: 20 });
    expect(max(r.exportKw, 720)).toBeLessThanOrEqual(20);
    expect(min(r.exportKw, 720)).toBeGreaterThan(13);
    expect(r.writes.length).toBeLessThanOrEqual(3);
  });

  it("holds under passing clouds", () => {
    const sun = (t: number) => 0.6 + 0.35 * Math.sin(t / 150);
    const r = simulate({ seconds: 7200, load: () => 30, plants: [plant({ sun })], maxExportKw: 0 });
    // The controller sees a cloud leave only on its next look, so a short
    // excess cannot be excluded; a lasting one can.
    let run = 0;
    let longest = 0;
    for (const e of r.exportKw.slice(120)) {
      run = e > 0.5 ? run + 1 : 0;
      longest = Math.max(longest, run);
    }
    expect(longest).toBeLessThanOrEqual(60);
  });

  it("starts the day limited when it ended limited", () => {
    const day = (t: number) => (t < 1200 ? 1 : t < 2400 ? 0 : Math.min(1, (t - 2400) / 900));
    const r = simulate({ seconds: 4200, load: () => 10, plants: [plant({ sun: day })], maxExportKw: 0 });
    expect(max(r.exportKw, 2700)).toBeLessThanOrEqual(6);
    expect(max(r.exportKw, 3500)).toBeLessThanOrEqual(0);
  });

  it("curtails the lowest priority number first and spares the others", () => {
    const r = simulate({
      seconds: 1200,
      load: () => 50,
      plants: [plant({ id: 1, priority: 1 }), plant({ id: 2, priority: 2, sun: () => 0.6 })],
      maxExportKw: 50,
    });
    expect(max(r.exportKw, 120)).toBeLessThanOrEqual(50);
    expect(r.writes.every((w) => w.id === 1)).toBe(true);
  });

  it("goes on to the next one when the first has nothing left", () => {
    const r = simulate({
      seconds: 1200,
      load: () => 10,
      plants: [plant({ id: 1, priority: 1, ratedKw: 50 }), plant({ id: 2, priority: 2 })],
      maxExportKw: 0,
    });
    expect(max(r.exportKw, 150)).toBeLessThanOrEqual(0);
    expect(r.state.get(1)!.pct).toBe(0);
    expect(r.state.get(2)!.pct).toBeGreaterThan(0);
  });

  it("makes up for an inverter that ignores its limit", () => {
    const r = simulate({
      seconds: 1800,
      load: () => 60,
      plants: [plant({ id: 1, priority: 1, ratedKw: 50, deaf: true }), plant({ id: 2, priority: 2 })],
      maxExportKw: 0,
    });
    expect(max(r.exportKw, 300)).toBeLessThanOrEqual(0);
  });

  it("holds everything while the grid meter is silent, instead of releasing", () => {
    const r = simulate({ seconds: 2400, load: () => 10, plants: [plant()], maxExportKw: 0, meterDead: (t) => t > 600 });
    expect(max(r.exportKw, 120)).toBeLessThanOrEqual(0);
    expect(r.writes.filter((w) => w.t > 600)).toEqual([]);
  });

  it("does not release an inverter because its own telemetry stopped", () => {
    const r = simulate({ seconds: 2400, load: () => 10, plants: [plant({ silentFrom: 600 })], maxExportKw: 0 });
    expect(max(r.exportKw, 120)).toBeLessThanOrEqual(0);
  });

  it("cuts an inverter it cannot see when nothing else is left to cut", () => {
    const r = simulate({ seconds: 2400, load: () => 10, plants: [plant({ silentFrom: 0 })], maxExportKw: 0, maxStepKw: 30 });
    expect(max(r.exportKw, 900)).toBeLessThanOrEqual(0);
  });

  it("moves by no more than the configured step", () => {
    const r = simulate({ seconds: 900, load: () => 0, plants: [plant()], maxExportKw: 0, maxStepKw: 25 });
    expect(r.writes.map((w) => w.pct).slice(0, 4)).toEqual([75, 50, 25, 0]);
  });

  it("lifts a limit that could not be needed even in full sun", () => {
    const asset = (output: number): CurtailAsset => ({
      meterId: 1, priority: 1, ratedKw: 100, channel, output: { value: output, at: 1e6 }, ceiling: { pct: 40, changedAt: 0 }, failing: false, reachable: true,
    });
    const at = (grid: number, output: number) =>
      decideCeilings({ pcc: { value: grid, at: 1e6 }, maxExportKw: 30, deadbandKw: 4, maxStepKw: 20, assets: [asset(output)], batteryChangeKw: 0, lastChange: 0, settleMs: SETTLE_MS })
        .ceilings.get(1);
    expect(at(90, 10)).toBeUndefined(); // 100 of load: at most 0 would go out
    expect(at(20, 10)).toBe(30); // 30 of load: the sun could push 70 out, so it follows in steps
    expect(at(90, 40)).toBe(60); // it is held at its limit now, and gets back what the step allows
  });

  it("takes the batteries' next move into account", () => {
    const asset: CurtailAsset = { meterId: 1, priority: 1, ratedKw: 100, channel, output: { value: 80, at: 1e6 }, ceiling: null, failing: false, reachable: true };
    const input: CurtailInput = {
      pcc: { value: -80, at: 1e6 },
      maxExportKw: 50,
      deadbandKw: 5,
      maxStepKw: 1000,
      assets: [asset],
      batteryChangeKw: -40, // a battery stops discharging: that alone is enough
      lastChange: 0,
      settleMs: SETTLE_MS,
    };
    expect(decideCeilings(input).ceilings.size).toBe(0);
    expect(decideCeilings({ ...input, batteryChangeKw: 0 }).ceilings.get(1)).toBe(47);
  });

  it("leaves a sleeping inverter alone until it wakes up", () => {
    const asset: CurtailAsset = {
      meterId: 1, priority: 1, ratedKw: 100, channel, output: null, ceiling: { pct: 40, changedAt: 0 }, failing: false, reachable: false,
    };
    const night: CurtailInput = {
      pcc: { value: 30, at: 1e6 }, maxExportKw: 0, deadbandKw: 5, maxStepKw: 25, assets: [asset], batteryChangeKw: 0, lastChange: 0, settleMs: SETTLE_MS,
    };
    expect(decideCeilings(night).ceilings.get(1)).toBe(40);
    // Awake, but without a reading of its production: back in steps.
    expect(decideCeilings({ ...night, assets: [{ ...asset, reachable: true }] }).ceilings.get(1)).toBe(65);
  });

  it("releases everything when the export limit is removed", () => {
    const asset: CurtailAsset = { meterId: 1, priority: 1, ratedKw: 100, channel, output: null, ceiling: { pct: 30, changedAt: 0 }, failing: false, reachable: true };
    const { ceilings } = decideCeilings({
      pcc: null, maxExportKw: null, deadbandKw: 5, maxStepKw: 25, assets: [asset], batteryChangeKw: 0, lastChange: 0, settleMs: SETTLE_MS,
    });
    expect(ceilings.size).toBe(0);
  });
});

describe("heldBackKw", () => {
  it("adds up what the ceilings take from the rating", () => {
    const assets = [
      { meterId: 1, ratedKw: 100 },
      { meterId: 2, ratedKw: 50 },
    ];
    expect(heldBackKw(assets, new Map([[1, 40]]))).toBe(60);
  });
});
