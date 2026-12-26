import { describe, expect, it } from "vitest";
import { instantsOf } from "@contracts/tz";
import { readPrices } from "@/lib/prices";

const SKOPJE = "Europe/Skopje";
const rows = (text: string, tz = SKOPJE, perKwh?: number) =>
  readPrices(text, tz, perKwh).prices.map((p) => [p.start.toISOString().slice(0, 16), p.importPrice, p.exportPrice]);

describe("reading a price table", () => {
  it("takes titles, times with and without an offset, and prices of export", () => {
    expect(
      rows("Start,Import,Export\n2026-08-13T00:00:00Z,0.084,0.061\n2026-08-13T03:00+02:00,0.079,\n2026-08-13 04:00,0.075,0\n"),
    ).toEqual([
      ["2026-08-13T00:00", 0.084, 0.061],
      ["2026-08-13T01:00", 0.079, null],
      // Summer time in Skopje.
      ["2026-08-13T02:00", 0.075, 0],
    ]);
    expect(rows("2026-01-13 04:00,0.075")).toEqual([["2026-01-13T03:00", 0.075, null]]);
  });

  it("takes what comes out of a European spreadsheet, and exchange prices per MWh", () => {
    expect(rows("Време;Цена\r\n13.08.2026 00:00 - 13.08.2026 01:00;84,37\r\n13.8.2026. 01:00;-5,2\r\n", SKOPJE, 0.001)).toEqual([
      ["2026-08-12T22:00", 0.08437, null],
      ["2026-08-12T23:00", -0.0052, null],
    ]);
    expect(rows("2026-08-13 00:00\t1.234,5\n2026-08-13 01:00\t1,234.5", "UTC", 0.001).map((r) => r[1])).toEqual([1.2345, 1.2345]);
    expect(rows('"2026-08-13 00:00","84,00"', "UTC")).toEqual([["2026-08-13T00:00", 84, null]]);
  });

  it("knows the day with 25 hours and the one with 23", () => {
    const night = (day: string, hours: string[]) => hours.map((h) => `${day} ${h},1`).join("\n");
    expect(rows(night("2026-10-25", ["01:00", "02:00", "02:00", "03:00"])).map((r) => r[0])).toEqual([
      "2026-10-24T23:00", "2026-10-25T00:00", "2026-10-25T01:00", "2026-10-25T02:00",
    ]);
    const spring = readPrices(night("2026-03-29", ["01:00", "02:00", "03:00"]), SKOPJE);
    expect(spring.prices.map((p) => p.start.toISOString().slice(0, 16))).toEqual(["2026-03-29T00:00", "2026-03-29T01:00"]);
    expect(spring.unread).toEqual(["2026-03-29 02:00,1"]);
  });

  it("gives back the rows it cannot read instead of guessing", () => {
    const text = ["2026-08-13 00:00,0.1", "13/08/2026 01:00,0.1", "2026-02-30 00:00,0.1", "2026-08-13 25:00,0.1", "2026-08-13 02:00,", "2026-08-13 03:00,n/a", "2026-08-13 04:00,0.1,x"];
    const { prices, unread } = readPrices(text.join("\n"), "UTC");
    expect(prices).toHaveLength(1);
    expect(unread).toEqual(text.slice(1));
    expect(readPrices("", "UTC")).toEqual({ prices: [], unread: [] });
    expect(readPrices("just some text", "UTC")).toEqual({ prices: [], unread: [] });
  });
});

describe("instantsOf", () => {
  const at = (iso: string) => instantsOf(SKOPJE, Date.parse(`${iso}Z`)).map((ms) => new Date(ms).toISOString().slice(0, 16));
  it("gives one instant, none or two", () => {
    expect(at("2026-07-01T12:00")).toEqual(["2026-07-01T10:00"]);
    expect(at("2026-03-29T02:30")).toEqual([]);
    expect(at("2026-10-25T02:30")).toEqual(["2026-10-25T00:30", "2026-10-25T01:30"]);
    expect(instantsOf("UTC", 0)).toEqual([0]);
  });
});
