// When something was measured, although the clock of the gateway may be wrong
// and the message may have waited.
import { describe, expect, it } from "vitest";
import { Clock, timeFrom } from "./clock";

const T = Date.parse("2026-11-03T10:00:00Z");
const S = 1000;
const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;

describe("a time as gateways write it", () => {
  it.each([
    [T / 1000, 0],
    [T, 0],
    [T / 1000 + 0.25, 250],
    [String(T / 1000), 0],
    ["2026-11-03T10:00:00Z", 0],
    ["2026-11-03T10:00:00.5Z", 500],
    ["2026-11-03 10:00:00", 0],
    ["2026/11/3 10:00", 0],
    ["2026-11-03T12:00:00+02:00", 0],
    ["2026-11-03T04:30:00-0530", 0],
    [" 2026-11-03 10:00:07.123456 ", 7123],
  ])("%s", (written, after) => expect(timeFrom(written)).toBe(T + after));

  it("is no time at all", () => {
    for (const v of [null, undefined, true, {}, "", "10:00", "03.11.2026 10:00", 0, 12, 946_684_799, "12345", 5e12, NaN]) expect(timeFrom(v), String(v)).toBeNull();
  });
});

describe("the clock of a gateway", () => {
  /** A message every `every` ms for a while, each `late` ms after the time it gives. */
  const messages = (clock: Clock, n: number, late: (i: number) => number, every = MIN, from = T) => {
    for (let i = 0; i < n; i++) clock.heard(from + i * every, from + i * every + late(i));
    return clock.behind;
  };

  it("is believed once several messages agree with it", () => {
    const clock = new Clock(null);
    expect(messages(clock, 3, () => 800)).toBeNull();
    expect(clock.at(T, T + HOUR)).toBe(T + HOUR); // not yet: from when it arrives
    expect(messages(clock, 6, () => 800, MIN, T + HOUR)).toBe(0);
    expect(clock.at(T, T + HOUR)).toBe(T);
    expect(clock.at(null, T + HOUR)).toBe(T + HOUR);
  });

  it("is corrected when it is wrong: another zone, or an hour behind", () => {
    const ahead = new Clock(null);
    expect(messages(ahead, 6, (i) => -2 * HOUR + 500 + (i % 3) * S)).toBe(-2 * HOUR + 500);
    expect(ahead.at(T + 2 * HOUR, T + S)).toBe(T + 500);
    const behind = new Clock(null);
    messages(behind, 6, () => HOUR);
    expect(behind.at(T, T + HOUR)).toBe(T + HOUR);
    expect(behind.at(T - 10 * MIN, T + HOUR)).toBe(T + 50 * MIN); // and this one has waited
  });

  it("is not taken for wrong because of what has waited", () => {
    const clock = new Clock(0);
    // After an hour without a connection it sends a minute of each second.
    for (let i = 0; i <= 60; i++) clock.heard(T + i * MIN, T + HOUR + i * S);
    expect(clock.behind).toBe(0);
    expect(clock.at(T + 7 * MIN, T + HOUR + 7 * S)).toBe(T + 7 * MIN);
    // The same before anything was known: what had waited is from when it came,
    // what is measured from now on is dated rightly.
    const fresh = new Clock(null);
    for (let i = 0; i <= 60; i++) fresh.heard(T + i * MIN, T + HOUR + i * S);
    expect(fresh.behind).toBeNull();
    expect(messages(fresh, 6, () => 400, MIN, T + 2 * HOUR)).toBe(0);
  });

  it("is followed when it is set, and when it drifts", () => {
    const clock = new Clock(null);
    messages(clock, 6, () => HOUR);
    expect(messages(clock, 6, () => 300, MIN, T + DAY)).toBe(0); // somebody has set it
    for (let day = 2; day < 30; day++) messages(clock, 6, () => day * 2 * S, MIN, T + day * DAY);
    expect(clock.behind).toBeGreaterThanOrEqual(56 * S);
  });

  it("is given up when it stands still", () => {
    const clock = new Clock(0);
    for (let i = 0; i < 8; i++) clock.heard(T, T + i * MIN);
    expect(clock.behind).toBeNull();
    expect(clock.at(T, T + 8 * MIN)).toBe(T + 8 * MIN);
  });

  it("dates nothing into the future, or into last year", () => {
    const clock = new Clock(0);
    expect(clock.at(T + MIN, T)).toBe(T);
    expect(clock.at(T - 32 * DAY, T)).toBe(T);
    expect(clock.at(T - 30 * DAY, T)).toBe(T - 30 * DAY);
  });
});
