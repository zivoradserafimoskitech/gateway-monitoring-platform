// When a device is written to, when it is left alone, and when it is let go.
import { describe, expect, it } from "vitest";
import type { EmsDeviceState } from "@db/schema";
import { afterWrite, nextStep, retryDelayMs, stopDue, type Want } from "./state";

const T = 1_800_000_000_000;
const MIN = 60_000;
const row = (over: Partial<EmsDeviceState> = {}): EmsDeviceState => ({
  meterId: 1,
  channel: "power",
  target: 40,
  applied: 40,
  source: "schedule",
  ref: "5",
  reason: null,
  blocked: null,
  status: "ok",
  attempts: 0,
  changedAt: new Date(T - 10 * MIN),
  sentAt: new Date(T - MIN),
  nextRetryAt: null,
  updatedAt: new Date(T - MIN),
  ...over,
});
const want = (over: Partial<Want> = {}): Want => ({ target: 40, source: "schedule", ref: "5", reason: null, blocked: null, ...over });
const at = { atRest: 0, reachable: true, now: T };

describe("a device that somebody wants something of", () => {
  it("is written to when it has not been told, or was told something else", () => {
    expect(nextStep(null, want(), at)).toEqual({ do: "write", want: want() });
    expect(nextStep(row(), want({ target: 25 }), at).do).toBe("write");
    expect(nextStep(row(), want({ target: 40.004 }), at).do).toBe("nothing");
  });

  it("is left alone while it holds the setpoint, but told again now and then", () => {
    expect(nextStep(row(), want(), at).do).toBe("nothing");
    expect(nextStep(row({ sentAt: new Date(T - 5 * MIN) }), want(), at).do).toBe("write");
    // At rest there is less to lose: once an hour.
    const idle = row({ target: 0, applied: 0, sentAt: new Date(T - 5 * MIN) });
    expect(nextStep(idle, want({ target: 0 }), at).do).toBe("nothing");
    expect(nextStep({ ...idle, sentAt: new Date(T - 60 * MIN) }, want({ target: 0 }), at).do).toBe("write");
    // A silent device keeps its setpoint; asking it to confirm would only fail.
    expect(nextStep(row({ sentAt: new Date(T - 50 * MIN) }), want(), { ...at, reachable: false }).do).toBe("nothing");
  });

  it("records who wants it and why when only that has changed", () => {
    expect(nextStep(row(), want({ source: "plan", ref: "volttrade" }), at)).toEqual({
      do: "note",
      want: want({ source: "plan", ref: "volttrade" }),
    });
  });

  it("is tried again after a failure when it is time, not on every round", () => {
    const failed = row({ status: "failed", attempts: 2, applied: 10, nextRetryAt: new Date(T + MIN) });
    expect(nextStep(failed, want(), at).do).toBe("nothing");
    expect(nextStep(failed, want({ target: 41 }), at).do).toBe("note"); // out of reach for any value
    expect(nextStep(failed, want(), { ...at, now: T + MIN }).do).toBe("write");
    // What was refused may be fine with another value.
    expect(nextStep({ ...failed, status: "rejected" }, want({ target: 41 }), at).do).toBe("write");
    expect(nextStep({ ...failed, status: "rejected" }, want(), at).do).toBe("nothing");
  });

  it("is taken back from a person who commanded it by hand", () => {
    expect(nextStep(row({ status: "manual", applied: null }), want(), at).do).toBe("write");
  });
});

describe("a device that nobody wants any more", () => {
  it("is brought to rest, and then forgotten", () => {
    expect(nextStep(row(), null, at)).toMatchObject({ do: "write", want: { target: 0, source: "release" } });
    expect(nextStep(row({ channel: "limit", target: 60, applied: 60 }), null, { ...at, atRest: 100 })).toMatchObject({
      do: "write",
      want: { target: 100 },
    });
    expect(nextStep(row({ target: 0, applied: 0 }), null, at)).toEqual({ do: "forget" });
    expect(nextStep(null, null, at)).toEqual({ do: "nothing" });
  });

  it("is not forgotten while its last setpoint may still be in it", () => {
    // Told 0, not confirmed: it may be running on with the 40 of before.
    const unsure = row({ target: 0, applied: 40, source: "release", status: "failed", attempts: 9, nextRetryAt: new Date(T) });
    expect(nextStep(unsure, null, at)).toMatchObject({ do: "write", want: { target: 0 } });
    // The first write failed: unknown is not zero either.
    expect(nextStep(row({ applied: null, status: "failed", nextRetryAt: new Date(T) }), null, at).do).toBe("write");
  });

  it("stays as a person left it", () => {
    expect(nextStep(row({ status: "manual" }), null, at)).toEqual({ do: "forget" });
  });
});

describe("the wait between attempts", () => {
  it("doubles, with a limit that depends on what went wrong", () => {
    expect([1, 2, 3, 4, 5, 9].map((n) => retryDelayMs(n, false, false) / 1000)).toEqual([30, 60, 120, 240, 300, 300]);
    expect(retryDelayMs(1, true, false)).toBe(5 * MIN);
    expect(retryDelayMs(9, true, false)).toBe(30 * MIN);
    expect(retryDelayMs(50, false, true)).toBe(60 * MIN); // released, but gone: once an hour, for good
  });
});

describe("the row after a write", () => {
  it("starts to count when the device has taken a new value", () => {
    const before = row();
    const same = afterWrite(1, "power", before, want(), { status: "ok", detail: "" }, T);
    expect(same).toMatchObject({ applied: 40, changedAt: before.changedAt, sentAt: new Date(T), attempts: 0 });
    const moved = afterWrite(1, "power", before, want({ target: 20 }), { status: "ok", detail: "" }, T);
    expect(moved).toMatchObject({ applied: 20, changedAt: new Date(T) });
  });

  it("keeps what the device last confirmed when a write fails", () => {
    const after = afterWrite(1, "power", row(), want({ target: 20 }), { status: "failed", detail: "timed out" }, T);
    expect(after).toMatchObject({ target: 20, applied: 40, status: "failed", attempts: 1, reason: "timed out", nextRetryAt: new Date(T + 30_000) });
    const again = afterWrite(1, "power", { ...after, updatedAt: new Date(T) }, want({ target: 20 }), { status: "failed", detail: "timed out" }, T);
    expect(again).toMatchObject({ attempts: 2, nextRetryAt: new Date(T + MIN) });
    expect(afterWrite(1, "power", null, want(), { status: "failed", detail: "x" }, T).applied).toBeNull();
  });
});

describe("an emergency stop", () => {
  it("writes zero until it is confirmed, and once more afterwards", () => {
    const lockedAt = T - 10_000;
    expect(stopDue(row(), lockedAt, T)).toBe(true); // was running when it was stopped
    const failed = row({ source: "stop", target: 0, applied: null, status: "failed", nextRetryAt: new Date(T + MIN) });
    expect(stopDue(failed, lockedAt, T)).toBe(false);
    expect(stopDue(failed, lockedAt, T + MIN)).toBe(true);
    // A write that had started before the stop may still have landed after it.
    const done = row({ source: "stop", target: 0, applied: 0, sentAt: new Date(lockedAt + 500) });
    expect(stopDue(done, lockedAt, T)).toBe(false);
    expect(stopDue(done, lockedAt, lockedAt + 45_000)).toBe(true);
    expect(stopDue({ ...done, sentAt: new Date(lockedAt + 46_000) }, lockedAt, T + 90_000)).toBe(false);
  });
});
