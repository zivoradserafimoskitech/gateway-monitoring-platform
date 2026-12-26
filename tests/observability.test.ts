import { afterEach, describe, expect, it, vi } from "vitest";
import { componentDown, safePath } from "../api/lib/observability";
import { loopStates, startLoop } from "../api/lib/loops";

describe("platform watchdog", () => {
  const beat = (component: string, ok: boolean) => ({ component, ok, detail: ok ? null : "why" });

  it("raises only when no replica is healthy", () => {
    // One of two replicas losing the broker used to raise and clear the same
    // alarm once a minute, because each judged the platform by itself.
    expect(componentDown([beat("mqtt", true), beat("mqtt", false)], "mqtt")).toBeNull();
    expect(componentDown([beat("mqtt", false), beat("mqtt", false)], "mqtt")).toMatchObject({ detail: "why" });
  });

  it("does not call an unused component broken", () => {
    expect(componentDown([beat("mqtt", true)], "poller")).toBeNull();
    expect(componentDown([], "mqtt")).toBeNull();
  });
});

describe("paths in logs and metrics", () => {
  it("never carry an export's download token", () => {
    expect(safePath("/api/exports/4f3c2b1a0099")).toBe("/api/exports/:token");
    expect(safePath("/api/exports/a%2Fb/c?x=1")).toBe("/api/exports/:token");
  });
  it("do not grow with the number of devices", () => {
    expect(safePath("/api/v1/meters/12/latest?from=1")).toBe("/api/v1/meters/:id/latest");
    expect(safePath("/api/v1/meters/12")).toBe("/api/v1/meters/:id");
    expect(safePath("/api/v1/sites")).toBe("/api/v1/sites");
  });
});

describe("starting background loops", () => {
  afterEach(() => vi.useRealTimers());

  it("keeps the others running when one fails, and tries it again", async () => {
    vi.useFakeTimers();
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    let attempts = 0;
    await startLoop("flaky", () => {
      if (++attempts === 1) throw new Error("module missing");
    }, 1000);
    await startLoop("steady", () => undefined);
    const state = (name: string) => loopStates().find((l) => l.name === name);
    expect(state("flaky")).toEqual({ name: "flaky", started: false, error: "module missing" });
    expect(state("steady")!.started).toBe(true);
    await vi.advanceTimersByTimeAsync(1000);
    expect(attempts).toBe(2);
    expect(state("flaky")).toEqual({ name: "flaky", started: true, error: null });
  });
});
