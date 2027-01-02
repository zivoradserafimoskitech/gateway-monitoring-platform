// The rules a setpoint passes before it reaches a device, and how the outcome
// is established. The device is simulated behind `withDevice`; the database is
// a stand-in that records the audit rows. The way to a real connection is
// covered by modbus-tcp.test.ts and tests/control-live.test.ts.
import { beforeEach, describe, expect, it, vi } from "vitest";
import { deviceProfiles, meters } from "@db/schema";
import { SimDevice } from "../../tests/helpers/sim-device";

const state = vi.hoisted(() => ({
  profile: null as null | Record<string, unknown>,
  lockedAt: null as Date | null,
  /** Called while the write waits for its connection. */
  whileWaiting: () => undefined as void,
  commands: [] as Array<Record<string, unknown>>,
  events: [] as Array<{ event: string; data: Record<string, unknown> }>,
  manual: [] as string[],
  device: null as unknown,
  link: null as Error | null,
}));

vi.mock("../queries/connection", () => {
  const rows = (table: unknown): unknown[] =>
    table === deviceProfiles
      ? state.profile
        ? [state.profile]
        : []
      : table === meters
        ? [{ at: state.lockedAt, reason: "test" }]
        : [];
  const chain = (result: unknown[]) => {
    const q: Record<string, unknown> = { then: (ok: (v: unknown) => unknown) => Promise.resolve(result).then(ok) };
    for (const m of ["where", "limit", "orderBy"]) q[m] = () => q;
    return q;
  };
  return {
    getDb: () => ({
      select: () => ({ from: (table: unknown) => chain(rows(table)) }),
      insert: () => ({
        values: (v: Record<string, unknown>) => {
          state.commands.push(v);
          return { $returningId: async () => [{ id: state.commands.length }] };
        },
      }),
      update: () => ({ set: (v: Record<string, unknown>) => ({ where: async () => Object.assign(state.commands.at(-1)!, v) }) }),
    }),
  };
});
vi.mock("../webhooks/dispatch", () => ({ emit: async (event: string, data: Record<string, unknown>) => void state.events.push({ event, data }) }));
vi.mock("../ems/state", () => ({ noteManualWrite: async (_id: number, key: string) => void state.manual.push(key) }));
vi.mock("./device-link", () => ({
  withDevice: async (_meter: unknown, fn: (unit: unknown) => Promise<unknown>) => {
    if (state.link) throw state.link;
    state.whileWaiting();
    const device = state.device as SimDevice;
    const ask = async (pdu: Buffer): Promise<Buffer> => {
      const answer = device.answer(pdu);
      if (!answer) throw new Error("Timed out");
      if (answer[0] & 0x80) throw Object.assign(new Error(`Modbus exception ${answer[1]}`), { modbusCode: answer[1] });
      return answer;
    };
    return fn({
      read: async (fc: number, start: number, words: number) => {
        const pdu = Buffer.from([fc, 0, 0, 0, 0]);
        pdu.writeUInt16BE(start, 1);
        pdu.writeUInt16BE(words, 3);
        return (await ask(pdu)).subarray(2);
      },
      write: async (fc: number, address: number, words: number[]) => {
        const pdu = Buffer.alloc(fc === 6 ? 5 : 6 + words.length * 2);
        pdu[0] = fc;
        pdu.writeUInt16BE(address, 1);
        if (fc === 16) {
          pdu.writeUInt16BE(words.length, 3);
          pdu[5] = words.length * 2;
        }
        words.forEach((w, i) => pdu.writeUInt16BE(w, (fc === 6 ? 3 : 6) + i * 2));
        await ask(pdu);
      },
    });
  },
}));

import { ControlError, executeAndLog, executeControl } from "./execute";

let device: SimDevice;
const meter = { id: 1, gatewayId: 7, name: "bess-1", model: "BESS-A", orgId: 3 } as never;
const profile = (over: Record<string, unknown> = {}) => ({
  model: "BESS-A",
  controllable: { dischargePowerKw: { address: 10, min: 0, max: 100, unit: "kW" } },
  verificationStatus: "bench_verified",
  allowUnverifiedControl: false,
  ...over,
});

beforeEach(() => {
  device = new SimDevice();
  Object.assign(state, { profile: profile(), lockedAt: null, whileWaiting: () => undefined, commands: [], events: [], manual: [], device, link: null });
});

describe("what is refused before anything is sent", () => {
  const refused = async (key: string, value: number, text: string): Promise<void> => {
    await expect(executeControl(meter, key, value)).rejects.toThrow(text);
    await expect(executeControl(meter, key, value)).rejects.toBeInstanceOf(ControlError);
    expect(device.requests).toEqual([]);
  };

  it("a key that is not on the whitelist", async () => {
    await refused("gridVoltage", 10, "'gridVoltage' is not controllable on model BESS-A (allowed: dischargePowerKw)");
    state.profile = profile({ controllable: null, verificationStatus: "draft" });
    await refused("anything", 1, "model has no writable registers");
    state.profile = null;
    await refused("dischargePowerKw", 1, "model has no writable registers");
  });

  it("a value outside the range, or one the register cannot hold", async () => {
    await refused("dischargePowerKw", 150, "value 150 out of range for 'dischargePowerKw' [0..100]");
    await refused("dischargePowerKw", -1, "out of range");
    await refused("dischargePowerKw", NaN, "out of range");
    state.profile = profile({ controllable: { x: { address: 1, min: 0, max: 100_000, scale: 10 } } });
    await refused("x", 100_000, "does not fit a u16 register");
    state.profile = profile({ controllable: { x: { address: 1, min: 0, max: 10, type: "u32", fc: 6 } } });
    await refused("x", 5, "needs fc16");
  });

  it("anything on a profile that nobody has verified", async () => {
    state.profile = profile({ verificationStatus: "draft" });
    await refused("dischargePowerKw", 40, 'Profile "BESS-A" is unverified');
  });

  it("anything but zero on a stopped device", async () => {
    state.lockedAt = new Date("2026-12-01T10:00:00Z");
    await refused("dischargePowerKw", 40, "emergency stop since 2026-12-01T10:00:00.000Z (test)");
    await expect(executeControl(meter, "dischargePowerKw", 0)).rejects.toThrow("emergency stop");
    await expect(executeControl(meter, "dischargePowerKw", 5, { stopping: true })).rejects.toThrow("emergency stop");
    expect(device.requests).toEqual([]);
    expect((await executeControl(meter, "dischargePowerKw", 0, { stopping: true })).status).toBe("ok");
    expect(device.writes).toEqual([{ address: 10, value: 0 }]);
  });

  it("a setpoint that was waiting for the bus while somebody stopped the device", async () => {
    state.whileWaiting = () => void (state.lockedAt = new Date());
    await expect(executeControl(meter, "dischargePowerKw", 40)).rejects.toThrow("emergency stop");
    expect(device.writes).toEqual([]);
  });
});

describe("how it ended", () => {
  it("ok when the register holds the value", async () => {
    const r = await executeControl(meter, "dischargePowerKw", 40);
    expect(r).toEqual({ status: "ok", detail: "40 kW: register 10 = 40, verified by read-back" });
    expect(device.requests).toEqual(["6:10", "3:10"]);
  });

  it("writes and checks values that take two registers", async () => {
    state.profile = profile({ controllable: { p: { address: 20, min: -500, max: 500, type: "float32", wordSwap: true } } });
    expect((await executeControl(meter, "p", -12.5)).status).toBe("ok");
    expect(device.requests).toEqual(["16:20", "3:20"]);
    expect(device.registers.get(21)).toBe(0xc148);
  });

  it("failed when the device refuses it, with the reason", async () => {
    device.refuse = (fc) => (fc === 6 ? 3 : null);
    const r = await executeControl(meter, "dischargePowerKw", 40);
    expect(r).toMatchObject({ status: "failed", detail: expect.stringContaining("the device refused register 10 = 40") });
  });

  it("failed when the register keeps another value, ok when it takes a moment", async () => {
    device.onWrite = () => undefined;
    device.registers.set(10, 7);
    expect(await executeControl(meter, "dischargePowerKw", 40)).toMatchObject({
      status: "failed",
      detail: expect.stringContaining("read-back mismatch: wrote 40 but register 10 reads 7"),
    });
    device.onWrite = (address, value) => void setTimeout(() => device.registers.set(address, value), 300);
    expect((await executeControl(meter, "dischargePowerKw", 41)).status).toBe("ok");
  });

  it("asks the register when only the answer was lost", async () => {
    device.silent = (fc) => fc === 6;
    expect((await executeControl(meter, "dischargePowerKw", 40)).status).toBe("ok");
    device.silent = true;
    expect(await executeControl(meter, "dischargePowerKw", 41)).toMatchObject({
      status: "failed",
      detail: expect.stringContaining("did not answer"),
    });
  });

  it("accepts a write-only register that acknowledged the write", async () => {
    device.refuse = (fc) => (fc === 3 ? 2 : null);
    expect(await executeControl(meter, "dischargePowerKw", 40)).toMatchObject({
      status: "ok",
      detail: expect.stringContaining("does not let it be read back"),
    });
  });

  it("failed when there is no way to the device", async () => {
    state.link = new Error("connect ECONNREFUSED 10.0.0.9:502");
    expect(await executeControl(meter, "dischargePowerKw", 40)).toEqual({ status: "failed", detail: "40 kW: connect ECONNREFUSED 10.0.0.9:502" });
  });
});

describe("a rehearsal", () => {
  it("says what would be written, and writes nothing", async () => {
    const r = await executeControl(meter, "dischargePowerKw", 40, { dryRun: true });
    expect(r).toEqual({ status: "preview", detail: "would write 40 kW to register 10 (fc6, u16 = 40) on bess-1" });
    state.lockedAt = new Date();
    expect((await executeControl(meter, "dischargePowerKw", 40, { dryRun: true })).detail).toContain("a real command would be refused");
    expect(device.requests).toEqual([]);
  });
});

describe("the record", () => {
  it("is written before the device is, and completed afterwards", async () => {
    state.whileWaiting = () => expect(state.commands).toMatchObject([{ status: "sent", controlKey: "dischargePowerKw", controlValue: 40, userId: 42 }]);
    await executeAndLog(meter, "dischargePowerKw", 40, 42);
    expect(state.commands).toHaveLength(1);
    expect(state.commands[0]).toMatchObject({ status: "ok", origin: null, result: "40 kW: register 10 = 40, verified by read-back" });
    expect(state.events).toMatchObject([{ event: "command.executed", data: { commandId: 1, status: "ok", value: 40, userId: 42 } }]);
  });

  it("names the strategy that wrote, and tells the EMS when a person did", async () => {
    await executeAndLog(meter, "dischargePowerKw", 40, null, { origin: "plan:manual" });
    expect(state.commands[0]).toMatchObject({ origin: "plan:manual", automatic: true, result: "40 kW: register 10 = 40, verified by read-back" });
    expect(state.manual).toEqual([]);
    await executeAndLog(meter, "dischargePowerKw", 41, 42);
    expect(state.commands[1]).toMatchObject({ origin: null, automatic: false });
    expect(state.manual).toEqual(["dischargePowerKw"]);
  });

  it("does not repeat itself when a value is written once more, unless the device does not take it", async () => {
    const again = { origin: "plan:manual", again: true };
    expect(await executeAndLog(meter, "dischargePowerKw", 40, null, again)).toMatchObject({ status: "ok" });
    expect(device.requests.length).toBeGreaterThan(0); // it was written
    expect([state.commands, state.events]).toEqual([[], []]);
    state.link = new Error("no route");
    await executeAndLog(meter, "dischargePowerKw", 40, null, again);
    expect(state.commands).toMatchObject([{ status: "failed", automatic: true, controlValue: 40, result: "40 kW: no route" }]);
    expect(state.events).toMatchObject([{ event: "command.executed", data: { commandId: 1, status: "failed" } }]);
  });

  it("keeps what was refused, and refuses it to the caller", async () => {
    await expect(executeAndLog(meter, "notAKey", 1, null)).rejects.toBeInstanceOf(ControlError);
    expect(state.commands[0]).toMatchObject({ status: "failed", result: expect.stringMatching(/^rejected: 'notAKey'/), userId: null });
    state.profile = profile({ verificationStatus: "draft" });
    await expect(executeAndLog(meter, "dischargePowerKw", 1, 42)).rejects.toThrow("unverified");
    expect(state.commands[1]).toMatchObject({ status: "failed", userId: 42 });
    expect(state.manual).toEqual([]);
  });

  it("marks everything written under the commissioning override", async () => {
    state.profile = profile({ verificationStatus: "draft", allowUnverifiedControl: true });
    await executeAndLog(meter, "dischargePowerKw", 40, 42);
    state.link = new Error("no route");
    await executeAndLog(meter, "dischargePowerKw", 40, 42);
    for (const c of state.commands) expect(c.result).toMatch(/^WARNING: commissioning override \(allowUnverifiedControl\) active — /);
    state.profile = profile({ verificationStatus: "field_verified" });
    state.link = null;
    expect((await executeControl(meter, "dischargePowerKw", 40)).detail).not.toContain("WARNING");
  });
});
