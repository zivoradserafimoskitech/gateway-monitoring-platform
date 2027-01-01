import { describe, it, expect } from "vitest";
import { deletionDueAt } from "./purge";

const NOW = new Date("2026-06-01T00:00:00.000Z");
const WEEK_LATER = "2026-06-08T00:00:00.000Z";

describe("when an organisation is deleted", () => {
  it("is as many days from now as were given", () => {
    expect(deletionDueAt(NOW, 7).toISOString()).toBe(WEEK_LATER);
    expect(deletionDueAt(NOW, 30).toISOString()).toBe("2026-07-01T00:00:00.000Z");
  });

  it("is never at once", () => {
    // A zero-day grace period is an immediate delete wearing the word
    // "scheduled", and this operation has nothing to inspect afterwards.
    for (const bad of [0, -1, Number.NaN]) expect(deletionDueAt(NOW, bad).toISOString()).toBe(WEEK_LATER);
  });
});
