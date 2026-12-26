// The arbiter in a closed loop: a simulated site whose meters answer to what
// the batteries do, sampled as rarely and as late as real ones.
import { describe, expect, it } from "vitest";
import {
  decideBatteries,
  socBlocks,
  strictest,
  type Battery,
  type Decision,
  type GridBalance,
  type LastCommand,
  type PeakConfig,
} from "./arbiter";

const battery = (meterId: number, over: Partial<Battery> = {}): Battery => ({
  meterId,
  minKw: -100,
  maxKw: 100,
  soc: 50,
  limits: { minSoc: null, maxSoc: null },
  plan: null,
  schedule: null,
  last: null,
  measured: null,
  ...over,
});
const GRID = 1;
const peak = (over: Partial<PeakConfig> = {}): PeakConfig => ({
  id: 7,
  sourceMeterId: GRID,
  bessMeterId: 10,
  thresholdKw: 100,
  hysteresisKw: 5,
  maxDischargeKw: 80,
  minSoc: null,
  sourceIncludesBess: true,
  ...over,
});

interface SimBattery {
  id: number;
  soc: number;
  capacityKwh?: number;
  /** Delivers at most this, whatever it is told. */
  delivers?: number;
  plan?: (t: number) => Battery["plan"];
  schedule?: (t: number) => Battery["schedule"];
  limits?: Battery["limits"];
  reportsPower?: boolean;
}

const SETTLE_MS = 10_000;

/** One second per step; the controller ticks every 30 s, meters report every
 *  `meterS`. Returns the import over time and every setpoint that was sent. */
function simulate(o: {
  seconds: number;
  load: (t: number) => number;
  batteries: SimBattery[];
  peaks?: PeakConfig[];
  grid?: Omit<GridBalance, "pcc" | "batteries">;
  meterS?: number;
  meterDead?: (t: number) => boolean;
  /** The meter measures only the load. */
  loadSide?: boolean;
}) {
  const last = new Map<number, LastCommand>();
  const real = new Map(o.batteries.map((b) => [b.id, { kw: 0, soc: b.soc, target: 0, since: 0 }]));
  const measured = new Map<number, { value: number; at: number }>();
  let sample: { value: number; at: number } | null = null;
  const importKw: number[] = [];
  const sent: Array<{ t: number; id: number; kw: number; source: string }> = [];
  const power: Record<number, number[]> = Object.fromEntries(o.batteries.map((b) => [b.id, []]));
  for (let t = 0; t < o.seconds; t++) {
    for (const b of o.batteries) {
      const r = real.get(b.id)!;
      if (t - r.since >= 2) r.kw = Math.sign(r.target) * Math.min(Math.abs(r.target), b.delivers ?? Infinity);
      r.soc -= (r.kw / 3600 / (b.capacityKwh ?? 200)) * 100;
      power[b.id].push(r.kw);
    }
    const grid = o.load(t) - [...real.values()].reduce((n, r) => n + r.kw, 0);
    importKw.push(grid);
    if (t % (o.meterS ?? 15) === 0) {
      if (!o.meterDead?.(t)) sample = { value: o.loadSide ? o.load(t) : grid, at: t * 1000 };
      for (const b of o.batteries) measured.set(b.id, { value: real.get(b.id)!.kw, at: t * 1000 });
    }
    if (t % 30 !== 17) continue;
    const fresh = sample && t * 1000 - sample.at <= 120_000 ? sample : null;
    const decisions = decideBatteries({
      batteries: o.batteries.map((b) =>
        battery(b.id, {
          soc: Math.round(real.get(b.id)!.soc * 10) / 10,
          limits: b.limits ?? { minSoc: null, maxSoc: null },
          plan: b.plan?.(t) ?? null,
          schedule: b.schedule?.(t) ?? null,
          last: last.get(b.id) ?? null,
          measured: b.reportsPower === false ? null : (measured.get(b.id) ?? null),
        }),
      ),
      peaks: o.peaks ?? [],
      grids: o.grid ? [{ ...o.grid, pcc: fresh, batteries: o.batteries.map((b) => b.id) }] : [],
      reading: () => fresh,
      settleMs: SETTLE_MS,
    });
    for (const b of o.batteries) {
      const d: Decision | undefined = decisions.get(b.id);
      const before = last.get(b.id);
      const kw = d?.kw ?? 0;
      if (d ? !before || Math.abs(before.kw - kw) >= 0.01 : before && before.kw !== 0) {
        sent.push({ t, id: b.id, kw, source: d?.source ?? "release" });
        Object.assign(real.get(b.id)!, { target: kw, since: t });
      }
      if (d) {
        const changedAt = before && Math.abs(before.kw - kw) < 0.01 ? before.changedAt : t * 1000;
        last.set(b.id, { target: kw, kw, source: d.source, ref: d.ref, blocked: d.blocked, changedAt });
      } else last.delete(b.id);
    }
  }
  return { importKw, sent, power, soc: (id: number) => real.get(id)!.soc };
}
const maxAfter = (xs: number[], from: number, to = xs.length) => Math.max(...xs.slice(from, to));
const minAfter = (xs: number[], from: number, to = xs.length) => Math.min(...xs.slice(from, to));

describe("peak shaving behind the grid meter", () => {
  it("brings the import under the threshold and leaves it there", () => {
    const r = simulate({ seconds: 3600, load: () => 130, batteries: [{ id: 10, soc: 80 }], peaks: [peak()] });
    expect(maxAfter(r.importKw, 90)).toBeLessThanOrEqual(100);
    expect(minAfter(r.importKw, 90)).toBeGreaterThan(95);
    // One command, not one per tick: the reading falling is not the load falling.
    expect(r.sent).toHaveLength(1);
  });

  it("follows the load and stops when the event is over", () => {
    const load = (t: number) => (t < 600 ? 90 : t < 1200 ? 150 : t < 1800 ? 120 : 70);
    const r = simulate({ seconds: 2700, load, batteries: [{ id: 10, soc: 80 }], peaks: [peak()] });
    expect(maxAfter(r.power[10], 0, 600)).toBe(0);
    expect(maxAfter(r.importKw, 700, 1200)).toBeLessThanOrEqual(100);
    expect(maxAfter(r.importKw, 1300, 1800)).toBeLessThanOrEqual(100);
    expect(minAfter(r.importKw, 1300, 1800)).toBeGreaterThan(94);
    expect(maxAfter(r.power[10], 1900)).toBe(0);
    expect(r.sent.at(-1)).toMatchObject({ kw: 0, source: "release" });
    expect(r.sent.length).toBeLessThanOrEqual(4);
  });

  it("does not chase a load that moves inside the band", () => {
    const r = simulate({
      seconds: 3600,
      load: (t) => 130 + 1.5 * Math.sin(t / 40),
      batteries: [{ id: 10, soc: 90 }],
      peaks: [peak()],
    });
    expect(maxAfter(r.importKw, 120)).toBeLessThanOrEqual(101);
    expect(r.sent.length).toBeLessThanOrEqual(4);
  });

  it("works with a meter that reports once a minute", () => {
    const load = (t: number) => (t < 900 ? 140 : 60);
    const r = simulate({ seconds: 1800, load, meterS: 60, batteries: [{ id: 10, soc: 80 }], peaks: [peak()] });
    expect(maxAfter(r.importKw, 200, 900)).toBeLessThanOrEqual(100);
    expect(maxAfter(r.power[10], 1100)).toBe(0);
  });

  it("does not wind up when the battery delivers less than it is told", () => {
    const load = (t: number) => (t < 1800 ? 150 : 105);
    const r = simulate({ seconds: 2400, load, batteries: [{ id: 10, soc: 80, delivers: 20 }], peaks: [peak()] });
    // 20 kW is all it has; when the load falls the excess is gone in two ticks.
    expect(minAfter(r.importKw, 1900)).toBeGreaterThan(94);
  });

  it("uses what it commanded when the battery's sign was never recorded", () => {
    const r = simulate({ seconds: 1800, load: () => 130, batteries: [{ id: 10, soc: 80, reportsPower: false }], peaks: [peak()] });
    expect(maxAfter(r.importKw, 90)).toBeLessThanOrEqual(100);
    expect(r.sent).toHaveLength(1);
  });

  it("ends the event when the meter goes silent", () => {
    const r = simulate({
      seconds: 1200,
      load: () => 130,
      batteries: [{ id: 10, soc: 80 }],
      peaks: [peak()],
      meterDead: (t) => t > 600,
    });
    expect(r.power[10][590]).toBeGreaterThan(30);
    expect(maxAfter(r.power[10], 600 + 120 + 40)).toBe(0);
  });

  it("limits what a plan may charge, without stopping the plan", () => {
    const r = simulate({
      seconds: 1800,
      load: (t) => (t < 900 ? 80 : 40),
      batteries: [{ id: 10, soc: 30, plan: () => ({ kw: -50, source: "optimizer", minSoc: null, maxSoc: null }) }],
      peaks: [peak()],
    });
    expect(maxAfter(r.importKw, 90, 900)).toBeLessThanOrEqual(100);
    expect(minAfter(r.power[10], 90, 900)).toBeLessThan(-15); // still charging with what is left
    expect(r.power[10].at(-1)).toBe(-50);
  });

  it("adds the second battery when the first is not enough", () => {
    const r = simulate({
      seconds: 1800,
      load: (t) => (t < 900 ? 120 : 190),
      batteries: [
        { id: 10, soc: 80 },
        { id: 11, soc: 80 },
      ],
      peaks: [peak({ maxDischargeKw: 50 }), peak({ id: 8, bessMeterId: 11, thresholdKw: 110 })],
    });
    expect(maxAfter(r.power[11], 0, 900)).toBe(0);
    expect(maxAfter(r.importKw, 1050)).toBeLessThanOrEqual(110);
    expect(r.power[10].at(-1)).toBe(50);
  });

  it("also works from a meter that sees only the load", () => {
    const load = (t: number) => (t < 900 ? 130 : 60);
    const r = simulate({
      seconds: 1500,
      load,
      loadSide: true,
      batteries: [{ id: 10, soc: 80 }],
      peaks: [peak({ sourceIncludesBess: false })],
    });
    expect(maxAfter(r.importKw, 90, 900)).toBeLessThanOrEqual(100);
    expect(maxAfter(r.power[10], 1000)).toBe(0);
    expect(r.sent).toHaveLength(2);
  });
});

describe("a battery that is not doing what the platform told it", () => {
  const at = (value: number, t = 1e6) => ({ value, at: t });
  const decide = (b: Partial<Battery>, sample: number) =>
    decideBatteries({ batteries: [battery(10, b)], peaks: [peak()], grids: [], reading: () => at(sample), settleMs: SETTLE_MS }).get(10);

  it("keeps its target while the writes fail, instead of asking for more each time", () => {
    // 130 kW of load, 32.5 kW wanted, and nothing has arrived at the battery.
    const last: LastCommand = { target: 32.5, kw: 0, source: "peak", ref: "7", blocked: null, changedAt: 1e6 - 60_000 };
    expect(decide({ last }, 130)).toMatchObject({ kw: 32.5, source: "peak" });
    expect(decide({ last: { ...last, changedAt: 1e6 - 1000 } }, 130)).toMatchObject({ kw: 32.5 }); // tried just now
  });

  it("takes over from a person where the battery is, not from zero", () => {
    // Discharging 30 kW by hand; the meter shows 110 and 100 is allowed.
    expect(decide({ measured: at(30) }, 110)).toMatchObject({ kw: 42.5 });
    // Inside the limit it is left alone.
    expect(decide({ measured: at(30) }, 95)).toBeUndefined();
  });
});

describe("limits on the state of charge", () => {
  it("bind peak shaving, which stops and does not flutter around the limit", () => {
    const r = simulate({
      seconds: 3600,
      load: () => 150,
      batteries: [{ id: 10, soc: 30, capacityKwh: 100, limits: { minSoc: 20, maxSoc: 90 } }],
      peaks: [peak()],
    });
    expect(r.soc(10)).toBeGreaterThan(19);
    expect(r.power[10].at(-1)).toBe(0);
    expect(r.sent.length).toBeLessThanOrEqual(3);
  });

  it("the strictest one wins, whichever setting it comes from", () => {
    expect(strictest({ minSoc: 10, maxSoc: null }, { minSoc: 25, maxSoc: 90 }, { minSoc: null, maxSoc: 80 })).toEqual({ minSoc: 25, maxSoc: 80 });
  });

  it("an unknown state of charge counts as outside the limits, in both directions", () => {
    const limits = { minSoc: 20, maxSoc: null };
    expect(socBlocks(10, null, limits, null)).toBe("unknown");
    expect(socBlocks(-10, null, limits, null)).toBe("unknown");
    expect(socBlocks(0, null, limits, null)).toBeNull();
    expect(socBlocks(10, null, { minSoc: null, maxSoc: null }, null)).toBeNull();
  });

  it("starts again only after the charge has moved away", () => {
    const limits = { minSoc: 20, maxSoc: 90 };
    expect(socBlocks(10, 20, limits, null)).toBe("low");
    expect(socBlocks(10, 21, limits, "low")).toBe("low");
    expect(socBlocks(10, 22, limits, "low")).toBeNull();
    expect(socBlocks(-10, 89, limits, "high")).toBe("high");
    expect(socBlocks(-10, 88, limits, "high")).toBeNull();
  });

  it("stop a schedule with an explicit zero, not with silence", () => {
    // Leaving the last setpoint in place is what discharged the battery
    // below its own target.
    const decide = (soc: number | null) =>
      decideBatteries({
        batteries: [battery(10, { soc, schedule: { id: 3, mode: "discharge", targetKw: 40, targetSoc: 30 } })],
        peaks: [],
        grids: [],
        reading: () => null,
        settleMs: SETTLE_MS,
      }).get(10);
    expect(decide(50)).toMatchObject({ kw: 40, source: "schedule", ref: "3", blocked: null });
    expect(decide(30)).toMatchObject({ kw: 0, blocked: "low" });
    expect(decide(null)).toMatchObject({ kw: 0, blocked: "unknown" });
  });

  it("a schedule's target ends charging at the top and discharging at the bottom", () => {
    const kw = (mode: "charge" | "discharge", soc: number) =>
      decideBatteries({
        batteries: [battery(10, { soc, schedule: { id: 3, mode, targetKw: null, targetSoc: 60 } })],
        peaks: [],
        grids: [],
        reading: () => null,
        settleMs: SETTLE_MS,
      }).get(10)!.kw;
    expect(kw("charge", 40)).toBe(-100);
    expect(kw("charge", 60)).toBe(0);
    expect(kw("discharge", 70)).toBe(100);
    expect(kw("discharge", 60)).toBe(0);
  });
});

describe("the base", () => {
  const only = (b: Partial<Battery>) =>
    decideBatteries({ batteries: [battery(10, b)], peaks: [], grids: [], reading: () => null, settleMs: SETTLE_MS }).get(10);
  const schedule = { id: 3, mode: "charge" as const, targetKw: 30, targetSoc: null };

  it("a plan goes before a schedule, and nothing means no decision", () => {
    expect(only({ schedule, plan: { kw: 12, source: "optimizer", minSoc: null, maxSoc: null } })).toMatchObject({ kw: 12, source: "plan" });
    expect(only({ schedule })).toMatchObject({ kw: -30, source: "schedule" });
    expect(only({})).toBeUndefined();
  });

  it("is cut to what the battery can do, and says so", () => {
    const plan = { kw: 250, source: "optimizer", minSoc: null, maxSoc: null };
    expect(only({ plan })).toMatchObject({ kw: 100, reason: "250 kW asked, the battery allows 100 kW" });
    expect(only({ minKw: 0, schedule })).toMatchObject({ kw: 0, reason: "the profile has no register for charging" });
  });
});

describe("the grid connection limit", () => {
  const grid = { siteId: 4, maxImportKw: 120, maxExportKw: 50, deadbandKw: 5 };
  const plan = (kw: number) => () => ({ kw, source: "optimizer", minSoc: null, maxSoc: null });

  it("takes back the discharge that would go over the export limit", () => {
    const load = (t: number) => (t < 900 ? 20 : 90);
    const r = simulate({ seconds: 1800, load, grid, batteries: [{ id: 10, soc: 90, plan: plan(100) }] });
    expect(minAfter(r.importKw, 90, 900)).toBeGreaterThanOrEqual(-50);
    expect(maxAfter(r.importKw, 90, 900)).toBeLessThan(-44);
    expect(r.power[10].at(-1)).toBe(100); // room again: the plan gets its power back
    expect(r.sent.length).toBeLessThanOrEqual(3);
  });

  it("takes back the charging that would go over the import limit", () => {
    const r = simulate({ seconds: 900, load: () => 70, grid, batteries: [{ id: 10, soc: 20, plan: plan(-100) }] });
    expect(maxAfter(r.importKw, 90)).toBeLessThanOrEqual(120);
    expect(minAfter(r.importKw, 90)).toBeGreaterThan(114);
  });

  it("shares it between the batteries of the site", () => {
    const r = simulate({
      seconds: 600,
      load: () => 0,
      grid,
      batteries: [
        { id: 10, soc: 90, plan: plan(60) },
        { id: 11, soc: 90, plan: plan(30) },
      ],
    });
    expect(minAfter(r.importKw, 90)).toBeGreaterThanOrEqual(-50);
    expect(r.power[10].at(-1)! / r.power[11].at(-1)!).toBeCloseTo(2, 1);
  });

  it("without a reading, does not let the batteries alone exceed it", () => {
    const r = simulate({ seconds: 300, load: () => 0, grid, meterDead: () => true, batteries: [{ id: 10, soc: 90, plan: plan(100) }] });
    expect(maxAfter(r.power[10], 0)).toBe(50);
  });

  it("keeps holding back when the meter goes silent", () => {
    const r = simulate({ seconds: 900, load: () => 20, grid, meterDead: (t) => t > 300, batteries: [{ id: 10, soc: 90, plan: plan(100) }] });
    expect(minAfter(r.importKw, 90)).toBeGreaterThanOrEqual(-50);
  });
});
