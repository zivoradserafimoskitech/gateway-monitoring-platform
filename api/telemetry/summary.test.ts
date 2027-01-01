import { describe, expect, it } from "vitest";
import { flows } from "./energy";
import { QUARTER_MS, readingsOf, summarise, type Sample } from "./summary";

const MIN = 60_000;
const T = Date.parse("2026-12-01T10:00:00Z");

describe("a quarter of an hour in one row", () => {
  it("holds the average and the limits of what was measured, and the counters", () => {
    const samples: Sample[] = [
      { meterId: 1, at: T, values: { activePowerKw: 10, energyImportKwh: 100, socPercent: 50 } },
      // A device that sends in parts: what is not in a sample is not zero.
      { meterId: 1, at: T + 5 * MIN, values: { activePowerKw: 20 } },
      { meterId: 1, at: T + 6 * MIN, values: { energyImportKwh: 101.5 } },
      { meterId: 1, at: T + 14 * MIN, values: { activePowerKw: 36, energyImportKwh: 104, voltageL1: NaN } },
      { meterId: 1, at: T + 15 * MIN, values: { energyImportKwh: 105 } },
      { meterId: 2, at: T, values: { energyTotalKwh: 7 } },
    ];
    expect(summarise(samples)).toEqual([
      {
        meterId: 1, start: T, minutes: 15, samples: 4,
        counters: { energyImportKwh: [[0, 100], [360, 101.5], [840, 104]] },
        stats: { activePowerKw: [22, 10, 36], socPercent: [50, 50, 50] },
      },
      { meterId: 1, start: T + QUARTER_MS, minutes: 15, samples: 1, counters: { energyImportKwh: [[0, 105]] }, stats: {} },
      { meterId: 2, start: T, minutes: 15, samples: 1, counters: { energyTotalKwh: [[0, 7]] }, stats: {} },
    ]);
    expect(summarise([])).toEqual([]);
  });

  it("gives the energy of all samples, whatever is read wrong in between", () => {
    const samples = Array.from({ length: 24 * 60 }, (_, i): Sample => {
      const energy = 5000 + i / 4;
      const wrong = i % 97 === 14 ? 0 : i % 131 === 15 ? energy * 1000 : null; // also at the edges of quarters
      return { meterId: 1, at: T + i * MIN, values: { energyImportKwh: wrong ?? energy, activePowerKw: 15 } };
    });
    const quarters = summarise(samples);
    expect(quarters).toHaveLength(96);
    const total = flows(readingsOf(quarters, "energyImportKwh")).reduce((s, f) => s + f.kwh, 0);
    expect(total).toBeCloseTo((24 * 60 - 1) / 4, 6);
    // In a quarter as it should be, two readings say it all.
    expect(quarters[1].counters.energyImportKwh.length).toBeLessThanOrEqual(3);
  });
});
