// The marks of a chart: round times, round values.
import { describe, expect, it } from "vitest";
import { longestStep, timeAxis, valueAxis } from "@/components/charts/axes";

const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;
/** On this machine's clock, as in a browser. */
const at = (...parts: [number, number, number, number?, number?]) => new Date(...parts).getTime();

describe("the axis of time", () => {
  it("has its marks at full hours, whenever the time begins", () => {
    const { ticks, by } = timeAxis(at(2026, 11, 30, 21, 26), at(2026, 11, 31, 21, 26));
    expect(by).toBe("time");
    expect(ticks.map((t) => new Date(t).getHours())).toEqual([0, 3, 6, 9, 12, 15, 18, 21]);
    expect(ticks.every((t) => new Date(t).getMinutes() === 0)).toBe(true);
  });

  it("goes down to five minutes, and up to months", () => {
    const hour = timeAxis(at(2027, 0, 1, 9, 3), at(2027, 0, 1, 10, 3)).ticks;
    expect(hour.map((t) => new Date(t).getMinutes())).toEqual([10, 20, 30, 40, 50, 0]);
    const week = timeAxis(at(2026, 11, 25, 21), at(2027, 0, 1, 21));
    expect([week.by, week.ticks.length]).toEqual(["day", 7]);
    expect(week.ticks.every((t) => new Date(t).getHours() === 0)).toBe(true);
    const year = timeAxis(at(2026, 0, 15), at(2027, 0, 15));
    expect([year.by, year.ticks.every((t) => new Date(t).getDate() === 1)]).toEqual(["month", true]);
    expect(year.ticks.length).toBeLessThanOrEqual(10);
  });

  it("does not bridge a time without data, but lets a slow device be slow", () => {
    const every = (ms: number, n: number) => Array.from({ length: n }, (_, i) => i * ms);
    expect(longestStep(every(MIN, 100), MIN)).toBe(3 * MIN);
    // it reports every quarter of an hour, and the chart has a place every two minutes
    expect(longestStep(every(15 * MIN, 50), 2 * MIN)).toBe(37.5 * MIN);
    expect(longestStep([5], DAY)).toBe(3 * DAY);
  });
});

describe("the axis of values", () => {
  it("has round marks, with nothing at all among them when it is about power", () => {
    expect(valueAxis("kW", [-55, 110.4])).toEqual({ ticks: [-100, -50, 0, 50, 100, 150], digits: 0 });
    expect(valueAxis("kW", [37, 39.5]).ticks).toEqual([0, 10, 20, 30, 40]);
    expect(valueAxis("kW", [0.2, 0.9])).toEqual({ ticks: [0, 0.2, 0.4, 0.6, 0.8, 1], digits: 1 });
    expect(valueAxis("%", [18.2, 96]).ticks).toEqual([0, 20, 40, 60, 80, 100]);
  });

  it("shows how a voltage or a frequency changes, not how far from nothing it is", () => {
    expect(valueAxis("V", [228.9, 233.2])).toEqual({ ticks: [228, 229, 230, 231, 232, 233, 234], digits: 0 });
    expect(valueAxis("Hz", [49.981, 50.019])).toEqual({ ticks: [49.98, 49.99, 50, 50.01, 50.02], digits: 2 });
    expect(valueAxis("kWh", [862_000, 862_110]).ticks).toEqual([862_000, 862_025, 862_050, 862_075, 862_100, 862_125]);
  });

  it("has room around a value that does not change, and something to show without any", () => {
    const { ticks } = valueAxis("V", [230, 230]);
    expect([ticks[0] < 230, ticks.at(-1)! > 230]).toEqual([true, true]);
    expect(valueAxis("kW", [0, 0]).ticks).toEqual(expect.arrayContaining([-1, 0, 1]));
    expect(valueAxis("V", []).ticks).toContain(0);
  });

  it("never has more than seven marks, and everything between the first and the last", () => {
    for (let i = 0; i < 500; i++) {
      const low = Math.sin(i * 12.9898) * 10 ** (i % 7);
      const high = low + Math.abs(Math.cos(i * 78.233)) * 10 ** ((i * 3) % 6) + 1e-6;
      const { ticks } = valueAxis("V", [low, high]);
      expect(ticks.length).toBeLessThanOrEqual(7);
      expect(ticks[0]).toBeLessThanOrEqual(low + 1e-3);
      expect(ticks.at(-1)).toBeGreaterThanOrEqual(high - 1e-3);
    }
  });
});
