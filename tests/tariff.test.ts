// §9.3: what electricity costs at a given time, and which tariff says so. What
// is done with the prices is tested in api/ems/planner.test.ts.
import { describe, it, expect } from "vitest";
import { pickTariff, priceAt, priceCurve, sellPrice, type TariffPeriod } from "../api/ems/tariff";

const H = 3_600_000;
const DAY = new Date("2026-03-10T00:00:00Z").getTime(); // a Tuesday (dow 2)

const period = (over: Partial<TariffPeriod> = {}): TariffPeriod => ({
  dayOfWeekMask: 0b1111111,
  startMin: 0,
  endMin: 0,
  importPrice: 0.1,
  exportPrice: null,
  ...over,
});

describe("priceAt", () => {
  it("reads an all-day period", () => {
    expect(priceAt(DAY + 9 * H, [period()], [])).toEqual({ importPrice: 0.1, exportPrice: null, source: "schedule" });
  });

  it("returns null when nothing covers the hour", () => {
    // A missing price is not zero and not an average: either would have the
    // optimiser plan a cycle on a number nobody supplied.
    const peakOnly = [period({ startMin: 17 * 60, endMin: 21 * 60 })];
    expect(priceAt(DAY + 9 * H, peakOnly, [])).toBeNull();
    expect(priceAt(DAY + 18 * H, peakOnly, [])).not.toBeNull();
  });

  it("lets a later period override an earlier one", () => {
    // A narrow exception listed after a broad default must win rather than
    // being shadowed by it.
    const rows = [period({ importPrice: 0.1 }), period({ startMin: 17 * 60, endMin: 21 * 60, importPrice: 0.4 })];
    expect(priceAt(DAY + 18 * H, rows, [])?.importPrice).toBe(0.4);
    expect(priceAt(DAY + 9 * H, rows, [])?.importPrice).toBe(0.1);
  });

  it("an explicit hourly price beats the schedule", () => {
    const got = priceAt(DAY + 9 * H, [period({ importPrice: 0.1 })], [
      { startMs: DAY + 9 * H, importPrice: 0.33, exportPrice: 0.05 },
    ]);
    expect(got).toEqual({ importPrice: 0.33, exportPrice: 0.05, source: "explicit" });
  });

  it("an hourly price holds for its hour, a quarter-hourly one for its quarter", () => {
    const at = (min: number, startsAt: number[]) =>
      priceAt(DAY + min * 60_000, [], startsAt.map((m) => ({ startMs: DAY + m * 60_000, importPrice: m, exportPrice: null })))?.importPrice;
    expect([540, 555, 599, 600].map((m) => at(m, [540]))).toEqual([540, 540, 540, undefined]);
    expect([540, 555, 570, 599].map((m) => at(m, [540, 555, 570, 585]))).toEqual([540, 555, 570, 585]);
  });

  it("respects the day mask", () => {
    // 2026-03-10 is a Tuesday (bit 2).
    expect(priceAt(DAY + 9 * H, [period({ dayOfWeekMask: 1 << 1 })], [])).toBeNull();
    expect(priceAt(DAY + 9 * H, [period({ dayOfWeekMask: 1 << 2 })], [])).not.toBeNull();
  });

  it("reads periods in the tariff's own zone", () => {
    // 16:00 UTC is 18:00 in Skopje (summer +2): inside a 17:00–21:00 local peak.
    const peak = [period({ startMin: 17 * 60, endMin: 21 * 60, importPrice: 0.4 })];
    const july = new Date("2026-07-14T16:00:00Z").getTime();
    expect(priceAt(july, peak, [], "Europe/Skopje")?.importPrice).toBe(0.4);
    expect(priceAt(july, peak, [], "UTC")).toBeNull();
  });

  it("a night period of Friday ends on Saturday morning", () => {
    const friday = [period({ dayOfWeekMask: 1 << 5, startMin: 22 * 60, endMin: 6 * 60 })];
    const at = (iso: string) => priceAt(Date.parse(iso), friday, []) !== null;
    expect(at("2026-03-13T23:00:00Z")).toBe(true);
    expect(at("2026-03-14T05:00:00Z")).toBe(true);
    expect(at("2026-03-13T05:00:00Z")).toBe(false); // that was Thursday's night
  });

  it("a wrapping night period covers both sides of midnight", () => {
    const night = [period({ startMin: 22 * 60, endMin: 6 * 60, importPrice: 0.05 })];
    expect(priceAt(DAY + 23 * H, night, [])?.importPrice).toBe(0.05);
    expect(priceAt(DAY + 2 * H, night, [])?.importPrice).toBe(0.05);
    expect(priceAt(DAY + 12 * H, night, [])).toBeNull();
  });
});

describe("priceCurve", () => {
  it("goes in quarters of an hour, starting with the rest of the current one", () => {
    const curve = priceCurve(DAY + 7 * 60_000, DAY + H, [period()], []);
    expect(curve.map((s) => [(s.from - DAY) / 60_000, (s.to - DAY) / 60_000])).toEqual([[7, 15], [15, 30], [30, 45], [45, 60]]);
  });

  it("shows the time that nothing prices, and ends with the last price", () => {
    const peakOnly = [period({ startMin: 17 * 60, endMin: 21 * 60 })];
    const curve = priceCurve(DAY + 16 * H, DAY + 24 * H, peakOnly, []);
    expect(curve.map((s) => s.price !== null)).toEqual([...Array(4).fill(false), ...Array(16).fill(true)]);
    expect(curve.at(-1)!.to).toBe(DAY + 21 * H);
    expect(priceCurve(DAY, DAY + 10 * H, peakOnly, [])).toEqual([]);
  });

  it("follows a period that does not start on the hour", () => {
    const curve = priceCurve(DAY, DAY + H, [period({ importPrice: 1 }), period({ startMin: 30, endMin: 60, importPrice: 2 })], []);
    expect(curve.map((s) => s.price!.importPrice)).toEqual([1, 1, 2, 2]);
  });
});

describe("sellPrice", () => {
  const price = (importPrice: number, exportPrice: number | null) => ({ importPrice, exportPrice, source: "schedule" as const });

  it("values a discharged kWh at the import it avoids", () => {
    expect(sellPrice(price(0.4, 0.05))).toBe(0.4);
  });

  it("prefers the export price only when export pays better", () => {
    expect(sellPrice(price(0.1, 0.3))).toBe(0.3);
  });

  it("handles an unpaid export", () => {
    expect(sellPrice(price(0.4, null))).toBe(0.4);
  });
});

describe("pickTariff", () => {
  const t = (id: number, siteId: number | null, orgId: number | null) => ({ id, siteId, orgId });

  it("prefers the site's own tariff, then the org default, then a global one", () => {
    const rows = [t(1, null, null), t(2, null, 7), t(3, 40, 7)];
    expect(pickTariff(rows, 40, 7)?.id).toBe(3);
    expect(pickTariff(rows.slice(0, 2), 40, 7)?.id).toBe(2);
    expect(pickTariff(rows.slice(0, 1), 40, 7)?.id).toBe(1);
  });

  it("does not depend on the order the rows came back in", () => {
    // The first version took the first org-or-global row it met, so the org
    // default and a global one swapped places with the database's row order.
    const a = [t(1, null, null), t(2, null, 7)];
    expect(pickTariff(a, 40, 7)?.id).toBe(2);
    expect(pickTariff([...a].reverse(), 40, 7)?.id).toBe(2);
  });

  it("takes the most recent of several at the same level", () => {
    expect(pickTariff([t(5, 40, 7), t(9, 40, 7), t(6, 40, 7)], 40, 7)?.id).toBe(9);
  });

  it("never applies another site's or another org's tariff", () => {
    expect(pickTariff([t(1, 41, 7)], 40, 7)).toBeNull();
    expect(pickTariff([t(1, null, 8)], 40, 7)).toBeNull();
    expect(pickTariff([t(1, 40, 8)], 40, 7)).toBeNull();
  });

  it("gives a device with no site or org only the global default", () => {
    expect(pickTariff([t(1, null, 7), t(2, null, null)], null, null)?.id).toBe(2);
    expect(pickTariff([t(1, 40, null)], null, null)).toBeNull();
  });

  it("returns null when nothing applies", () => {
    expect(pickTariff([], 40, 7)).toBeNull();
  });
});
