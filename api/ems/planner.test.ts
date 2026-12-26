// The planner decides whether a battery worth six figures is cycled, so what
// matters here is the money: against the best there is, on made-up days, and
// that it never plans what the battery cannot do.
import { describe, expect, it } from "vitest";
import { planBattery, type BatteryLimits, type PlanResult } from "./planner";
import { priceCurve, type PriceStep } from "./tariff";

const H = 3_600_000;
const DAY = Date.parse("2026-03-10T00:00:00Z");

const limits = (over: Partial<BatteryLimits> = {}): BatteryLimits => ({
  capacityKwh: 100,
  maxChargeKw: 50,
  maxDischargeKw: 50,
  roundTripEfficiency: 0.9,
  minSocPct: 10,
  maxSocPct: 90,
  cycleCost: 0,
  ...over,
});
const kw = (n: number) => ({ maxChargeKw: n, maxDischargeKw: n });
/** One price per hour, from midnight; null = not known. */
const day = (prices: Array<number | null>, from = 0): PriceStep[] =>
  priceCurve(DAY + from * H, DAY + prices.length * H, [], prices.flatMap((p, h) => (p === null ? [] : [{ startMs: DAY + h * H, importPrice: p, exportPrice: null }])));
const hour = (ms: number): number => (ms - DAY) / H;
/** The blocks in which something happens: [from hour, to hour, kW]. */
const moves = (r: PlanResult): number[][] => r.blocks.filter((b) => b.kw !== 0).map((b) => [hour(b.from), hour(b.to), b.kw]);
const span = (n: number, p: number): number[] => Array.from({ length: n }, () => p);

describe("a two-price tariff", () => {
  // Night 0.10 until 06:00, day 0.20, peak 0.40 from 17:00 to 21:00.
  const tariff = [...span(6, 0.1), ...span(11, 0.2), ...span(4, 0.4), ...span(3, 0.2)];

  it("charges over the night and discharges over the peak, evenly", () => {
    const r = planBattery(day(tariff), limits(), 10);
    // 80 kWh to fill: 84.3 kWh from the grid in six hours, 75.9 back in four.
    expect(moves(r)).toEqual([[0, 6, -14.05], [17, 21, 18.97]]);
    expect(r.blocks.map((b) => b.socPct)).toEqual([90, 90, 10, 10]);
    expect(r.setpoints).toEqual([
      { ts: "2026-03-10T00:00:00.000Z", kw: -14.05 },
      { ts: "2026-03-10T06:00:00.000Z", kw: 0 },
      { ts: "2026-03-10T17:00:00.000Z", kw: 18.97 },
      { ts: "2026-03-10T21:00:00.000Z", kw: 0 },
    ]);
    expect(r.grossMargin).toBeCloseTo(75.89 * 0.4 - 84.33 * 0.1, 1);
  });

  it("goes on discharging when it is made anew in the middle of the peak", () => {
    // The first planner saw no hour to charge in any more, dropped the
    // discharge, and left the battery full at the best price of the day.
    const r = planBattery(day(tariff, 18.5), limits(), 60);
    expect(moves(r)).toEqual([[18.5, 21, 18.97]]);
    expect(r.blocks.at(-1)!.socPct).toBe(10);
  });

  it("uses what is in the battery already", () => {
    const full = planBattery(day(tariff), limits(), 90);
    expect(moves(full)).toEqual([[17, 21, 18.97]]);
    const half = planBattery(day(tariff), limits(), 50);
    expect(moves(half)[0][2]).toBeCloseTo(-12.5, 5); // a quarter of its power, rather than a trickle
    expect(half.blocks.at(-1)!.socPct).toBe(10);
  });

  it("does not run an inverter far below its rating all night", () => {
    const r = planBattery(day(tariff), limits(kw(100)), 80); // 10 kWh short of full
    expect(moves(r)[0]).toEqual([0, 0.25, -25]);
    expect(moves(r)[1][0]).toBe(0.25);
    expect(moves(r)[1][1]).toBe(0.5);
  });

  it("does nothing when a cycle costs more than it brings", () => {
    const r = planBattery(day(tariff), limits({ cycleCost: 40 }), 50);
    expect(moves(r)).toEqual([]);
    expect(r.setpoints).toEqual([{ ts: "2026-03-10T00:00:00.000Z", kw: 0 }]);
    expect(r).toMatchObject({ grossMargin: 0, wearCost: 0, netMargin: 0, reason: "not_worth_it" });
  });

  it("charges wear for every kWh taken out, and only takes it where it pays", () => {
    const r = planBattery(day(tariff), limits({ cycleCost: 10 }), 10);
    expect(r.wearCost).toBeCloseTo(8, 5); // 80 of 100 kWh
    expect(r.netMargin).toBeCloseTo(r.grossMargin - 8, 5);
  });
});

describe("hourly market prices", () => {
  it("never discharges before it has charged", () => {
    const r = planBattery(day([0.4, 0.1]), limits(), 10);
    expect(moves(r)).toEqual([]);
  });

  it("does not sell at the end of the day what it would have to buy back", () => {
    const r = planBattery(day([0.2, 0.2, 0.19, 0.18]), limits(), 90);
    expect(moves(r)).toEqual([]);
  });

  it("takes both of the day's peaks when there is time to refill in between", () => {
    const r = planBattery(day([0.05, 0.05, 0.3, 0.3, 0.06, 0.06, 0.5, 0.5]), limits(), 10);
    const kwh = (from: number, to: number) => r.blocks.filter((b) => hour(b.from) >= from && hour(b.to) <= to).reduce((n, b) => n + (b.kw * (b.to - b.from)) / H, 0);
    expect(kwh(0, 2)).toBeCloseTo(-84.3, 0);
    expect(kwh(2, 4)).toBeCloseTo(75.9, 0);
    expect(kwh(4, 6)).toBeCloseTo(-84.3, 0);
    expect(kwh(6, 8)).toBeCloseTo(75.9, 0);
  });

  it("makes room for hours with a negative price, and is paid for charging", () => {
    const r = planBattery(day([0.1, 0.1, -0.05, -0.05, 0.12, 0.12]), limits(kw(40)), 60);
    expect(moves(r)[0]).toEqual([0, 2, expect.any(Number)]);
    expect(moves(r)[0][2]).toBeGreaterThan(0);
    expect(r.blocks.find((b) => hour(b.to) === 4)!.socPct).toBeGreaterThan(80);
    expect(r.netMargin).toBeGreaterThan(0);
  });

  it("does nothing in hours without a price, and stops where the prices end", () => {
    const r = planBattery(day([0.1, 0.1, null, 0.5, 0.5, null]), limits(), 10);
    expect(moves(r).map(([from, to]) => [from, to])).toEqual([[0, 2], [3, 5]]);
    expect(r.blocks.map((b) => b.price?.importPrice ?? null)).toEqual([0.1, null, 0.5]);
    expect(hour(r.blocks.at(-1)!.to)).toBe(5);
    expect(planBattery(day([null, null]), limits(), 10).reason).toBe("no_prices");
  });

  it("starts with what is left of the current quarter of an hour", () => {
    const r = planBattery(day([0.05, 0.5], 0.4), limits(kw(100)), 10);
    expect(moves(r)[0][0]).toBeCloseTo(0.4, 9);
    expect(moves(r)[0][1]).toBe(1);
  });
});

describe("what the battery can do", () => {
  it("respects its limits from wherever it starts", () => {
    const prices = day([0.05, 0.05, 0.5, 0.5]);
    expect(planBattery(prices, limits(), 5).blocks.at(-1)!.socPct).toBe(10); // below its minimum: only charged
    expect(planBattery(prices, limits(), 97).blocks[0]).toMatchObject({ kw: 0 }); // above its maximum: never charged
  });

  it("plans only the direction in which it can be commanded", () => {
    const prices = day([0.05, 0.05, 0.5, 0.5]);
    const r = planBattery(prices, limits({ maxChargeKw: 0 }), 50);
    expect(moves(r)).toEqual([[2, 4, expect.any(Number)]]);
    expect(moves(r)[0][2]).toBeGreaterThan(0);
    expect(planBattery(prices, limits({ maxChargeKw: 0 }), 10).reason).toBe("not_worth_it");
    expect(moves(planBattery(prices, limits({ maxDischargeKw: 0 }), 50))).toEqual([]);
  });

  it("says what is missing", () => {
    const prices = day([0.05, 0.5]);
    expect(planBattery(prices, limits({ capacityKwh: 0 }), 50).reason).toBe("no_capacity");
    expect(planBattery(prices, limits(kw(0)), 50).reason).toBe("no_capacity");
    expect(planBattery(prices, limits({ minSocPct: 50, maxSocPct: 50 }), 50).reason).toBe("no_usable_energy");
    expect(planBattery(prices, limits({ capacityKwh: 0 }), 50).setpoints).toEqual([]);
  });

  // The plan is worked out on 200 levels and in tenths of the power. The best
  // there is comes from a finer calculation of another kind: with hourly
  // prices, hour by hour the marginal value of the store.
  it("comes within one percent of the best possible, and never leaves the limits", () => {
    let seed = 7;
    const random = () => (seed = (seed * 16807) % 2147483647) / 2147483647;
    for (let n = 0; n < 40; n++) {
      const prices = Array.from({ length: 24 }, () => Math.round((0.05 + 0.4 * random()) * 1000) / 1000);
      const l = limits({ maxChargeKw: 10 + 90 * random(), maxDischargeKw: 10 + 90 * random(), roundTripEfficiency: 0.8 + 0.18 * random(), cycleCost: 6 * random() });
      const soc = 100 * random();
      const r = planBattery(day(prices), l, soc);
      const best = optimum(prices, l, soc);
      expect(r.netMargin).toBeGreaterThan(best * 0.99 - 0.02);
      expect(r.netMargin).toBeLessThan(best + 0.02);
      for (const b of r.blocks) {
        expect(b.kw).toBeLessThanOrEqual(l.maxDischargeKw + 0.01);
        expect(b.kw).toBeGreaterThanOrEqual(-l.maxChargeKw - 0.01);
        expect(b.socPct).toBeGreaterThanOrEqual(Math.min(soc, 10) - 0.1);
        expect(b.socPct).toBeLessThanOrEqual(Math.max(soc, 90) + 0.1);
      }
    }
  });
});

/** The most a battery can earn, exactly: the worth of the store is a falling
 *  staircase of kWh, each at the price it will bring. */
function optimum(prices: number[], l: BatteryLimits, socPct: number): number {
  const eta = Math.sqrt(l.roundTripEfficiency);
  const usable = (l.capacityKwh * (l.maxSocPct - l.minSocPct)) / 100;
  const start = Math.min(usable, Math.max(0, (l.capacityKwh * (socPct - l.minSocPct)) / 100));
  const wear = l.cycleCost / l.capacityKwh;
  const refill = Math.min(...prices) / eta;
  type Stair = { kwh: number; worth: number };
  // Backwards: in each hour up to `out` kWh may leave at one price and up to
  // `in` kWh may come at another. Merging those two steps into the staircase
  // and shifting it by what may leave is the exact solution.
  let stairs: Stair[] = [{ kwh: usable, worth: refill }];
  let sure = 0; // worth of an empty store
  for (const p of [...prices].reverse()) {
    const out = l.maxDischargeKw / eta;
    const inn = l.maxChargeKw * eta;
    const all = [...stairs, { kwh: out, worth: p * eta - wear }, { kwh: inn, worth: p / eta }].sort((a, b) => b.worth - a.worth);
    // The first `inn` kWh are bought at worst even by an empty store.
    let skip = inn;
    sure -= inn * (p / eta);
    const next: Stair[] = [];
    let room = usable;
    for (const s of all) {
      const taken = Math.min(skip, s.kwh);
      skip -= taken;
      sure += taken * s.worth;
      const kept = Math.min(room, s.kwh - taken);
      room -= kept;
      if (kept > 0) next.push({ kwh: kept, worth: s.worth });
    }
    stairs = next;
  }
  let left = start;
  let total = sure;
  for (const s of stairs) {
    const taken = Math.min(left, s.kwh);
    left -= taken;
    total += taken * s.worth;
  }
  return total - refill * start;
}
