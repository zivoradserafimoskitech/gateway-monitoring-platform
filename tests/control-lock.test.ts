// §9.4 emergency stop. That a stopped device is refused, however the command
// comes, is tested in api/control/execute.test.ts and on a simulated site in
// tests/ems-live.test.ts. Here: the order of things, and that there is no way
// around the one function that asks for the lock.
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";

const log = vi.hoisted(() => ({
  steps: [] as string[],
  controllable: {} as Record<string, unknown>,
  recordFails: false,
  write: async (_key: string): Promise<{ status: string; detail: string }> => ({ status: "ok", detail: "" }),
}));
vi.mock("../api/queries/connection", () => ({
  getDb: () => ({
    update: () => ({
      set: (v: Record<string, unknown>) => ({
        where: async () => {
          log.steps.push("status" in v ? `outcome: ${v.status}` : v.controlLockedAt ? `lock (${v.controlLockReason})` : "unlock");
          return [{ affectedRows: 1 }];
        },
      }),
    }),
    insert: () => ({
      values: (v: Record<string, unknown>) => ({
        $returningId: async () => {
          log.steps.push(`record: ${v.kind} by ${v.userId}`);
          if (log.recordFails) throw new Error("the disk is full");
          return [{ id: 1 }];
        },
      }),
    }),
  }),
}));
vi.mock("../api/control/execute", async (original) => {
  const { ControlError, put, rowFor } = await original<typeof import("../api/control/execute")>();
  return {
    ControlError,
    put,
    rowFor,
    controllableForModel: async () => log.controllable,
    executeAndLog: async (_m: unknown, key: string, value: number, userId: number, opts: { origin: string; stopping: boolean }) => {
      log.steps.push(`${key}=${value} by ${userId}, ${opts.origin}${opts.stopping ? ", through the lock" : ""}`);
      return log.write(key);
    },
  };
});
vi.mock("../api/ems/state", () => ({
  recordStop: async (_id: number, channel: string, ok: boolean) => void log.steps.push(`${channel} ${ok ? "stopped" : "to be tried again"}`),
}));

import { emergencyStop, releaseStop } from "../api/control/stop";

const meter = { id: 1, model: "M" } as never;
const kw = (address: number) => ({ address, min: 0, max: 50, unit: "kW" });

describe("pressing the emergency stop", () => {
  beforeEach(() => {
    log.steps = [];
    log.recordFails = false;
    log.write = async () => ({ status: "ok", detail: "" });
    log.controllable = { chargePowerKw: kw(1), dischargePowerKw: kw(2), activePowerLimitPct: { address: 3, min: 0, max: 100 } };
  });

  it("locks first, so that nobody can command the device after the zero", async () => {
    expect(await emergencyStop(meter, 7, "smoke")).toEqual({
      stopped: true,
      detail: "chargePowerKw → 0, dischargePowerKw → 0, activePowerLimitPct → 0",
    });
    expect(log.steps).toEqual([
      "lock (smoke)",
      "record: stop by 7",
      "chargePowerKw=0 by 7, stop, through the lock",
      "dischargePowerKw=0 by 7, stop, through the lock",
      "activePowerLimitPct=0 by 7, stop, through the lock",
      "power stopped",
      "limit stopped",
      "outcome: ok",
    ]);
    await releaseStop(meter, 8);
    expect(log.steps.slice(-2)).toEqual(["unlock", "record: release by 8"]);
  });

  it("stops the device also when it cannot be written down that somebody pressed it", async () => {
    log.recordFails = true;
    expect((await emergencyStop(meter, 7, null)).stopped).toBe(true);
    expect(log.steps).toContain("chargePowerKw=0 by 7, stop, through the lock");
  });

  it("holds the lock, says so and goes on trying when the device does not confirm", async () => {
    log.write = async (key) => {
      if (key === "chargePowerKw") throw new Error("no route to host");
      return key === "dischargePowerKw" ? { status: "failed", detail: "did not answer" } : { status: "ok", detail: "" };
    };
    const r = await emergencyStop(meter, 7, null);
    expect(r.stopped).toBe(false);
    expect(r.detail).toBe("NOT confirmed at zero — chargePowerKw: no route to host; dischargePowerKw: did not answer");
    expect(log.steps[0]).toBe("lock (null)");
    expect(log.steps).toContain("power to be tried again");
    expect(log.steps.at(-1)).toBe("outcome: failed");
    // One register that fails does not keep the others from being set.
    expect(log.steps.filter((s) => s.includes("=0"))).toHaveLength(3);
  });

  it("does not claim that a device without setpoints has stopped", async () => {
    log.controllable = {};
    expect((await emergencyStop(meter, 7, null)).stopped).toBe(false);
    expect(log.steps).toEqual(["lock (null)", "record: stop by 7", "outcome: failed"]);
  });
});

describe("the one way to a device", () => {
  const files = readdirSync("api", { recursive: true, encoding: "utf8" })
    .filter((f) => f.endsWith(".ts") && !f.endsWith(".test.ts"))
    .map((f) => ({ file: f.split(path.sep).join("/"), text: readFileSync(path.join("api", f), "utf8") }));
  const using = (what: RegExp) => files.filter((f) => what.test(f.text)).map((f) => f.file).sort();

  it("writes only in executeControl", () => {
    // The lock, the whitelist and the range are checked there. A controller
    // that opened a connection of its own would have none of them.
    expect(using(/\bunit\.write\(/)).toEqual(["control/execute.ts"]);
    expect(using(/new ModbusRTU\(/)).toEqual(["lib/modbus-tcp.ts"]);
    expect(using(/buildWriteRequest\(/)).toEqual(["modbus.ts", "mqtt/c30-bus.ts"]);
  });

  it("is reached by operators and administrators only", () => {
    const router = files.find((f) => f.file === "routers/control.ts")!.text;
    for (const name of ["execute", "preview", "setLock"]) expect(router).toMatch(new RegExp(`\\n  ${name}: operator\\b`));
  });
});
