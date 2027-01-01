// Days and months as the calendar of a place has them: reports, schedules and
// "today" begin and end where its clocks say so.
import { describe, expect, it } from "vitest";
import { addDays, calendarSpans, isDate, localDate, startOfDay } from "@contracts/tz";

const HOUR = 3_600_000;
const at = (iso: string) => Date.parse(iso);

describe("a day", () => {
  it("begins at midnight of the place", () => {
    expect(startOfDay("UTC", "2026-12-27")).toBe(at("2026-12-27T00:00:00Z"));
    expect(startOfDay("Europe/Skopje", "2026-12-27")).toBe(at("2026-12-26T23:00:00Z"));
    expect(startOfDay("Europe/Skopje", "2026-07-01")).toBe(at("2026-06-30T22:00:00Z"));
    expect(startOfDay("Asia/Kolkata", "2026-12-27")).toBe(at("2026-12-26T18:30:00Z"));
  });

  it("is the one that the calendar there shows", () => {
    expect(localDate("Europe/Skopje", at("2026-12-26T22:59:59Z"))).toBe("2026-12-26");
    expect(localDate("Europe/Skopje", at("2026-12-26T23:00:00Z"))).toBe("2026-12-27");
    expect(localDate("America/New_York", at("2027-01-01T03:00:00Z"))).toBe("2026-12-31");
  });

  it("has 23 hours in spring and 25 in autumn", () => {
    const hours = (date: string) => calendarSpans("Europe/Skopje", date, date, "day").map((s) => (s.end - s.start) / HOUR);
    expect(hours("2026-03-29")).toEqual([23]);
    expect(hours("2026-10-25")).toEqual([25]);
    expect(hours("2026-10-26")).toEqual([24]);
  });

  it("begins later where the clocks are put forward at midnight", () => {
    // Santiago, 6 September 2026: after 23:59 comes 01:00.
    const day = startOfDay("America/Santiago", "2026-09-06");
    expect(localDate("America/Santiago", day)).toBe("2026-09-06");
    expect(localDate("America/Santiago", day - 1)).toBe("2026-09-05");
  });

  it("may begin twice, and then the first time counts", () => {
    // Havana, 1 November 2026: after 00:59 comes 00:00 once more.
    const day = startOfDay("America/Havana", "2026-11-01");
    expect(day).toBe(at("2026-11-01T04:00:00Z"));
    expect(startOfDay("America/Havana", "2026-11-02") - day).toBe(25 * HOUR);
  });

  it("is written in one way, and is one that there is", () => {
    expect(["2026-12-27", "2024-02-29"].map(isDate)).toEqual([true, true]);
    for (const wrong of ["2026-02-30", "2026-02-29", "2026-13-01", "2026-00-10", "2026-1-1", "27.12.2026", "2026-12-27T00:00", ""]) {
      expect(isDate(wrong), wrong).toBe(false);
    }
    expect([addDays("2026-12-31", 1), addDays("2024-03-01", -1)]).toEqual(["2027-01-01", "2024-02-29"]);
  });
});

describe("the days and months of a report", () => {
  it("follow each other without a gap", () => {
    for (const zone of ["UTC", "Europe/Skopje", "America/Santiago", "Australia/Lord_Howe"]) {
      for (const by of ["day", "month"] as const) {
        const spans = calendarSpans(zone, "2026-01-01", "2026-12-31", by);
        expect(spans).toHaveLength(by === "day" ? 365 : 12);
        expect(spans.slice(1).every((s, i) => s.start === spans[i].end)).toBe(true);
        expect(spans[0].start).toBe(startOfDay(zone, "2026-01-01"));
        expect(spans.at(-1)!.end).toBe(startOfDay(zone, "2027-01-01"));
      }
    }
  });

  it("begin and end with the days asked for, also in the middle of a month", () => {
    const spans = calendarSpans("Europe/Skopje", "2026-10-15", "2026-12-03", "month");
    expect(spans.map((s) => s.label)).toEqual(["2026-10", "2026-11", "2026-12"]);
    expect([spans[0].start, spans[2].end]).toEqual([startOfDay("Europe/Skopje", "2026-10-15"), startOfDay("Europe/Skopje", "2026-12-04")]);
    expect(calendarSpans("UTC", "2026-12-31", "2026-12-31", "month")).toEqual([{ label: "2026-12", start: at("2026-12-31T00:00:00Z"), end: at("2027-01-01T00:00:00Z") }]);
  });
});
