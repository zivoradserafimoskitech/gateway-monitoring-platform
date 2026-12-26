import { describe, expect, it } from "vitest";
import { inWindow } from "../contracts/tz";

// Schedules, tariff periods and on-call shifts all read their times by this.
describe("inWindow", () => {
  const always = { dayOfWeekMask: 127, startMin: 0, endMin: 0 };

  it("takes [start, end) on its weekdays, and all day when both are equal", () => {
    const window = { dayOfWeekMask: 1 << 3, startMin: 480, endMin: 600 }; // Wednesday 08:00–10:00
    expect([479, 480, 599, 600].map((m) => inWindow(window, 3, m))).toEqual([false, true, true, false]);
    expect(inWindow(window, 4, 500)).toBe(false);
    expect(inWindow(always, 3, 1439)).toBe(true);
    expect(inWindow({ ...always, dayOfWeekMask: 1 }, 3, 100)).toBe(false);
  });

  it("a window past midnight belongs to the day on which it starts", () => {
    const night = { dayOfWeekMask: 1 << 5, startMin: 1320, endMin: 120 }; // Friday 22:00–02:00
    expect(inWindow(night, 5, 1320)).toBe(true);
    expect(inWindow(night, 6, 119)).toBe(true); // Saturday 01:59 is still Friday night
    expect(inWindow(night, 6, 120)).toBe(false);
    expect(inWindow(night, 5, 60)).toBe(false); // Friday 01:00 was Thursday night
    expect(inWindow(night, 6, 1320)).toBe(false);
  });
});
