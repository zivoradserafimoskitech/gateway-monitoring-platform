// What a counter says about energy, also when it is read badly.
import { describe, expect, it } from "vitest";
import { energyBetween, flows, telling, type CounterReading } from "./energy";

const MIN = 60_000;
const T = Date.parse("2026-12-01T10:00:00Z");
/** One value a minute, or [minute, value]. */
const readings = (...values: Array<number | [number, number]>): CounterReading[] =>
  values.map((v, i) => (Array.isArray(v) ? { at: T + v[0] * MIN, value: v[1] } : { at: T + i * MIN, value: v }));
const total = (r: CounterReading[]) => Math.round(flows(r).reduce((s, f) => s + f.kwh, 0) * 1000) / 1000;
const edges = (from: number, to: number, stepMin: number) => Array.from({ length: (to - from) / stepMin + 1 }, (_, i) => T + (from + i * stepMin) * MIN);

describe("the energy between readings of a counter", () => {
  it("is their difference, however far apart they are", () => {
    expect(total(readings(1000, 1000.5, 1000.5, 1002))).toBe(2);
    expect(total(readings([0, 1000], [600, 1050]))).toBe(50);
    expect(flows(readings(5))).toEqual([]);
    expect(flows([])).toEqual([]);
  });

  it("does not count a value that was read wrong", () => {
    expect(total(readings(1000, 0, 1001))).toBe(1);
    expect(total(readings(1000, 0, 0, 0, 1001))).toBe(1);
    expect(total(readings(1000, 500, 0, 1001))).toBe(1);
    expect(total(readings(1000, 50_000, 0, 1001))).toBe(1);
    expect(total(readings(2, 1000, 1001, 1002))).toBe(1000); // nothing to tell it by
    expect(total(readings(99_999, 1000, 1001, 1002, 1003))).toBe(3);
    expect(total(readings(1000, 99_999, 1001))).toBe(1);
    expect(total(readings(1000, 99_999, 99_999.5, 1001, 1002))).toBe(2);
    expect(total(readings(1_000_000, 1_005_000, 1_000_001))).toBe(1);
    // the word order of a 32-bit value torn between two reads
    expect(total(readings(65_535, 131_071, 65_536, 0, 65_537))).toBe(2);
    // slightly below the reading before the wrong one
    expect(total(readings(1000, 99_999, 999.99, 1000.5))).toBe(0.5);
    expect(flows(readings(1000, 0, 1001)).every((f) => !f.restart)).toBe(true);
  });

  it("counts only what the new count adds after a new start", () => {
    const f = flows(readings(1000, 1001, 0, 0.5, 2, 3));
    expect(f.map((x) => x.kwh)).toEqual([1, 0, 0.5, 1.5, 1]);
    expect(f.map((x) => x.restart)).toEqual([false, true, false, false, false]);
    // three odd values may still be wrong
    expect(total(readings(1000, 1001, 0, 0.5, 2))).toBe(1);
    // and goes on counting when the new count passes the old one
    const years = Array.from({ length: 1200 }, (_, i): [number, number] => [i * 60, i]);
    expect(total(readings([-60, 1000], [-30, 1000], ...years))).toBe(1199);
    // a value read wrong after that is still seen as one
    expect(total(readings(1000, 1000, 0, 10, 20, 0, 20.1, 30))).toBe(30);
    // a used meter in its place, which has counted more
    const used = flows(readings(1000, 1001, 25_001, 25_002, 25_003, 25_004));
    expect(used.map((x) => [x.kwh, x.restart])).toEqual([[1, false], [0, true], [1, false], [1, false], [1, false]]);
  });

  it("goes on where the count was, however long another one was read", () => {
    const night = Array.from({ length: 60 }, (_, i): [number, number] => [i * 10 + 10, 0]);
    // an inverter that shows zero while it sleeps, or the highest value there is
    for (const asleep of [0, 42_949_672.95]) {
      const f = flows(readings([-10, 999], [0, 1000], ...night.map(([m]): [number, number] => [m, asleep]), [610, 1000.5], [620, 1002], [630, 1003], [640, 1004]));
      expect(f).toEqual([
        { from: T - 10 * MIN, to: T, kwh: 1, restart: false },
        { from: T, to: T + 610 * MIN, kwh: 0.5, restart: false },
        { from: T + 610 * MIN, to: T + 620 * MIN, kwh: 1.5, restart: false },
        { from: T + 620 * MIN, to: T + 630 * MIN, kwh: 1, restart: false },
        { from: T + 630 * MIN, to: T + 640 * MIN, kwh: 1, restart: false },
      ]);
    }
    // another meter, whose own count is kept
    const lower = flows(readings([0, 1000], [10, 0], [600, 20], [3000, 30], [5000, 50], [5010, 1000.5]));
    expect(lower.map((x) => [x.kwh, x.restart])).toEqual([[0, false], [20, false], [10, false], [20, false], [0.5, false]]);
    const higher = flows(readings([0, 1000], [10, 3000], [600, 3020], [3000, 3030], [5000, 3050], [5010, 1000.5], [5020, 1001], [5030, 1002], [5040, 1003]));
    expect(higher.map((x) => x.kwh)).toEqual([0, 20, 10, 20, 0.5, 0.5, 1, 1]);
    // A month offline is no jump: what it counted then has been used.
    const month = 30 * 1440;
    expect(total(readings([0, 0], [month, 800], [month + 3000, 850], [month + 10_000, 1000], [month + 10_010, 0], [month + 10_020, 0.1], [month + 10_030, 0.2], [month + 10_040, 0.3]))).toBe(1000.3);
  });

  it("does not take it for production when an inverter wakes up and shows its count again", () => {
    const zero = (from: number, to: number) => Array.from({ length: (to - from) / 10 }, (_, i): [number, number] => [from + i * 10, 0]);
    const day = (from: number, count: number) => Array.from({ length: 48 }, (_, i): [number, number] => [from + i * 10, count + i]);
    // Asleep from before midnight, and again in the evening: 47 kWh in between.
    const r = readings(...zero(0, 420), ...day(420, 5000.5), ...zero(900, 1560));
    expect(total(r)).toBe(47);
    expect(flows(r).some((f) => f.restart)).toBe(false);
    // The same within one day of a new one: it had counted only 30 kWh until then.
    expect(total(readings(...zero(0, 420), ...day(425, 30)))).toBe(47);
    // Two days: what it showed the evening before is known.
    const two = readings(...day(0, 5000), ...zero(480, 1200), ...day(1200, 5047.5));
    expect(total(two)).toBe(94.5);
    expect(flows(two).some((f) => f.restart)).toBe(false);
    // Another inverter in its place, put in overnight.
    const other = flows(readings(...day(0, 200), ...zero(480, 1200), ...day(1200, 9000)));
    expect([other.reduce((sum, f) => sum + f.kwh, 0), other.filter((f) => f.restart).length]).toEqual([94, 2]);
  });

  it("counts from the first kilowatt-hour of a new device on", () => {
    expect(total(readings(0, 0, 0, 0.5, 1, 1.5))).toBe(1.5);
    expect(total(readings(0, 0, 1, 1, 1))).toBe(1);
    // of a large one too
    expect(total(readings(0, 40, 80, 121))).toBe(121);
  });

  it("does not mind a counter that trembles", () => {
    expect(total(readings(5.1, 5.2, 5.1, 5.2, 5.1, 5.3))).toBe(0.2);
    // back from a power cut with what it had saved last
    expect(total(readings(1000, 1004, 1005, 1006, 1007, 1003, 1005, 1007.5))).toBe(7.5);
  });
});

describe("the few readings that say as much as all", () => {
  it("are the first and the last when nothing is odd", () => {
    expect(telling(readings(1, 2, 3, 4, 5))).toEqual(readings([0, 1], [4, 5]));
    expect(telling(readings(7))).toEqual(readings(7));
    expect(telling([])).toEqual([]);
    expect(telling(readings(1000, 0, 1001, 1002, 1003))).toEqual(readings([0, 1000], [4, 1003]));
    // both sides of a new start, and enough of the new count to believe it
    expect(telling(readings(995, 996, 997, 998, 999, 1000, 0, 1, 2, 3, 4, 5, 6))).toEqual(
      readings([0, 995], [2, 997], [3, 998], [4, 999], [5, 1000], [6, 0], [7, 1], [8, 2], [9, 3], [12, 6]),
    );
    const slow = readings([0, 980], [15, 990], [30, 1000], [45, 1], [60, 5], [75, 9]);
    expect(telling(slow)).toEqual(readings([0, 980], [30, 1000], [45, 1], [75, 9]));
    // and the time of a jump: an inverter wakes up
    expect(telling(readings(0, 0, 0, 1000, 1001, 1002))).toEqual(readings([0, 0], [2, 0], [3, 1000], [5, 1002]));
  });

  it("tell of a new count also when it has got past the old one", () => {
    const year = [...Array.from({ length: 100 }, (_, i): [number, number] => [i * 60, 900 + i]), ...Array.from({ length: 5000 }, (_, i): [number, number] => [6000 + i * 60, i])];
    const few = telling(readings(...year));
    expect(few.length).toBeLessThan(8);
    expect(total(few)).toBe(99 + 4999);
    expect(total(readings(...year))).toBe(99 + 4999);
    // A few minutes after it has started, when there was not much on the old one.
    const young = readings(0, 1, 2, 3, 4, 5, 0.5, 1.5, 2.5, 3.5, 4.5, 5.5, 6.5, 7.5, 8.5);
    expect([total(young), total(telling(young))]).toEqual([13, 13]);
    // A used meter: what it had counted elsewhere is no part of it, however much follows.
    const used = readings(1000, 1001, 25_001, ...Array.from({ length: 900 }, (_, i): [number, number] => [3 + i * 60, 25_002 + i * 100]));
    expect([total(used), total(telling(used))]).toEqual([1 + 1 + 89_900, 1 + 1 + 89_900]);
  });

  it("say the same as all, whatever has happened", () => {
    let seed = 11;
    const random = () => (seed = (seed * 48_271) % 2_147_483_647) / 2_147_483_647;
    const sum = (r: CounterReading[]) => flows(r).reduce((s, f) => s + f.kwh, 0);
    for (let round = 0; round < 300; round++) {
      const all: CounterReading[] = [];
      let count = random() < 0.3 ? 0 : 20_000 * random();
      let passed = 0;
      const pace = 0.2 + 3 * random();
      const sleeps = random() < 0.5;
      const days = sleeps ? 2 : 12;
      const replaced = random() < 0.6 ? Math.floor(random() * days) : -1;
      for (let day = 0; day < days; day++) {
        if (day === replaced) count = 0;
        for (let quarter = 0; quarter < 96; quarter++) {
          const at = T + (day * 96 + quarter) * 15 * MIN;
          const light = quarter >= 30 && quarter < 70;
          if (!sleeps || light) {
            const kwh = pace * random();
            count += kwh;
            if (all.length > 0 && !(day === replaced && quarter === (sleeps ? 30 : 0))) passed += kwh;
            all.push({ at, value: count });
          } else if (all.length > 0) all.push({ at, value: 0 });
        }
      }
      // But for what it counted before it was seen: a quarter or so.
      expect(Math.abs(sum(all) - passed), `round ${round}`).toBeLessThan(2 * pace);
      expect(sum(telling(all)), `round ${round}, the few`).toBeCloseTo(sum(all), 6);
    }
  });

  it("give the same energy, wherever the time is cut into pieces", () => {
    // Repeatable: a small generator of numbers instead of Math.random().
    let seed = 7;
    const random = () => (seed = (seed * 48_271) % 2_147_483_647) / 2_147_483_647;
    const sum = (r: CounterReading[]) => flows(r).reduce((s, f) => s + f.kwh, 0);
    for (let round = 0; round < 300; round++) {
      const all: CounterReading[] = [];
      let count = 1000 * random();
      let wrong = 0;
      let next = 2;
      for (let i = 0; i < 90; i++) {
        count += random();
        // Now and then up to three values in a row that are far off.
        if (wrong === 0 && i >= next && i < 80 && random() < 0.12) wrong = 1 + Math.floor(random() * 3);
        const off = wrong > 0;
        if (off && --wrong === 0) next = i + 5;
        all.push({ at: T + i * MIN, value: off ? (random() < 0.5 ? 0 : count * 50) : count });
      }
      expect(sum(all)).toBeCloseTo(count - all[0].value, 6);
      const size = 1 + Math.floor(random() * 20);
      const pieces: CounterReading[] = [];
      for (let i = 0; i < all.length; i += size) pieces.push(...telling(all.slice(i, i + size)));
      expect(sum(pieces)).toBeCloseTo(count - all[0].value, 6);
    }
  });

  it("stay few, whatever a broken device sends", () => {
    const noise = Array.from({ length: 900 }, (_, i) => (i % 2 ? 0 : 1000 - i));
    expect(telling(readings(...noise)).length).toBeLessThanOrEqual(20);
  });
});

describe("energy by the quarter of an hour", () => {
  it("is measured between samples that follow each other", () => {
    const every2 = readings(...Array.from({ length: 31 }, (_, i): [number, number] => [i * 2 - 1, 100 + i]));
    expect(energyBetween(edges(0, 45, 15), flows(every2))).toEqual([
      { kwh: expect.closeTo(7.5, 6), quality: "measured", restart: false },
      { kwh: expect.closeTo(7.5, 6), quality: "measured", restart: false },
      { kwh: expect.closeTo(7.5, 6), quality: "measured", restart: false },
    ]);
  });

  it("adds up to the difference of the counter, whatever the length", () => {
    const r = readings(...Array.from({ length: 1441 }, (_, i): [number, number] => [i, 500 + i / 10]));
    for (const step of [1, 7, 15, 45, 60, 1440]) {
      const parts = energyBetween(edges(0, Math.floor(1440 / step) * step, step), flows(r));
      expect(parts.reduce((s, b) => s + b.kwh!, 0)).toBeCloseTo((Math.floor(1440 / step) * step) / 10, 6);
      expect(parts.every((b) => b.quality === "measured")).toBe(true);
    }
  });

  it("is spread over a gap, and says so", () => {
    const b = energyBetween(edges(0, 60, 15), flows(readings([-1, 100], [0, 100], [60, 104], [61, 104])));
    expect(b.map((x) => x.kwh)).toEqual([1, 1, 1, 1]);
    expect(b.map((x) => x.quality)).toEqual(["estimated", "estimated", "estimated", "estimated"]);
    // Nothing has passed: that is certain, however long nobody looked.
    const still = energyBetween(edges(0, 60, 15), flows(readings([-1, 100], [61, 100])));
    expect(still.map((x) => [x.kwh, x.quality])).toEqual(Array(4).fill([0, "measured"]));
    // Within a day the same gap changes nothing.
    expect(energyBetween([T - 720 * MIN, T + 720 * MIN], flows(readings([-720, 0], [0, 100], [60, 104], [720, 200])))).toEqual([
      { kwh: 200, quality: "measured", restart: false },
    ]);
  });

  it("is measured when next to nothing passed while nobody looked", () => {
    // An inverter that is off at night: a little before it is heard again.
    const days = (kwhAtDawn: number) => [
      ...Array.from({ length: 49 }, (_, i): [number, number] => [i * 10, 100 + i]),
      ...Array.from({ length: 49 }, (_, i): [number, number] => [1440 + i * 10, 148 + kwhAtDawn + i]),
      [2880, 196 + 2 * kwhAtDawn] as [number, number],
    ];
    expect(energyBetween([T, T + 1440 * MIN], flows(readings(...days(0.5)))).map((e) => e.quality)).toEqual(["measured"]);
    const noon = [T - 480 * MIN, T + 960 * MIN, T + 2400 * MIN]; // from midnight to midnight
    expect(energyBetween(noon, flows(readings([-500, 100], ...days(0.5)))).map((e) => e.quality)).toEqual(["measured", "measured"]);
    expect(energyBetween(noon, flows(readings([-500, 100], ...days(20)))).map((e) => e.quality)).toEqual(["estimated", "estimated"]);
  });

  it("is missing where nothing is known, and rough where only a part is", () => {
    const b = energyBetween(edges(0, 60, 15), flows(readings([20, 100], [25, 101], [30, 102], [35, 103])));
    expect(b.map((x) => [x.kwh, x.quality])).toEqual([[null, "missing"], [2, "estimated"], [1, "estimated"], [null, "missing"]]);
  });

  it("marks the time in which the counter started anew", () => {
    const b = energyBetween(edges(0, 30, 15), flows(readings(...Array.from({ length: 31 }, (_, i): [number, number] => [i, i < 20 ? 1000 + i : i - 20]))));
    expect(b[0]).toEqual({ kwh: 15, quality: "measured", restart: false });
    expect(b[1]).toEqual({ kwh: 14, quality: "estimated", restart: true });
  });

  it("counts two readings of the same second", () => {
    const b = energyBetween(edges(0, 15, 15), flows(readings([0, 10], [5, 11], [5, 12], [15, 13])));
    expect(b[0].kwh).toBe(3);
  });
});
