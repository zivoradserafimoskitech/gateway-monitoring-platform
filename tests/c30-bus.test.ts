// The RS-485 bus behind a transparent gateway: one request at a time, and no
// answer is ever taken for the answer to something else. Real MySQL, because
// the database is what makes that hold with several replicas; the bus and the
// broker are simulated.
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { eq, sql } from "drizzle-orm";
import { c30Requests, commands, meters, telemetry } from "@db/schema";
import type { Gateway, Meter } from "@db/schema";
import type { RegisterDef } from "@contracts/modbus";
import { createTestDatabase, MYSQL_TEST_URL } from "./helpers/database";
import { addGateway, addMeter, addProfile, loadMeter } from "./helpers/plant";
import { answerRtu, SimDevice } from "./helpers/sim-device";
import { buildReadRequest } from "../api/modbus";

process.env.C30_ANSWER_TIMEOUT_MS = "500";
process.env.TELEMETRY_WAL_DIR = "off";
process.env.TELEMETRY_FLUSH_MS = "20";

const f32 = (key: string, address: number): RegisterDef => ({ key, label: key, address, functionCode: 3, type: "float32", scale: 1, unit: "" });
const u16 = (key: string, address: number): RegisterDef => ({ ...f32(key, address), type: "u16" });

describe.skipIf(!MYSQL_TEST_URL)("the bus behind a C30", () => {
  let drop: () => Promise<void>;
  let db: ReturnType<typeof import("../api/queries/connection").getDb>;
  let bus: typeof import("../api/mqtt/c30-bus");
  let frames: typeof import("../api/mqtt/c30-frames");
  let fleet: typeof import("../api/ingest/fleet");
  let loop: typeof import("../api/mqtt/c30-loop");
  let publish: typeof import("../api/mqtt/publish");
  let broker: never;

  let gateway: Gateway;
  let meter: Meter;
  let device: SimDevice;
  let sent: Array<{ topic: string; frame: Buffer; expiry?: number }>;
  /** Milliseconds an answer takes; null = it is held until `deliver()`. */
  let delay: number | null;
  let held: Buffer[];

  const uplink = (frame: Buffer) => frames.handleC30Frame(gateway, frame);
  const deliver = async () => {
    for (const frame of held.splice(0)) await uplink(frame);
  };
  const stored = async (samples = 1) => {
    await vi.waitFor(async () => expect(await db.$count(telemetry, eq(telemetry.meterId, meter.id))).toBeGreaterThanOrEqual(samples));
    return db.select().from(telemetry).where(eq(telemetry.meterId, meter.id)).orderBy(telemetry.id);
  };
  const setFloat = (address: number, value: number) => {
    const buf = Buffer.alloc(4);
    buf.writeFloatBE(value);
    device.registers.set(address, buf.readUInt16BE(0));
    device.registers.set(address + 1, buf.readUInt16BE(2));
  };
  const plant = async (map: RegisterDef[], over: Partial<Meter> = {}) => {
    const model = `M${Math.random().toString(36).slice(2, 10)}`;
    await addProfile(db, model, { registerMap: map, controllable: { powerKw: { address: 300, min: -50, max: 50, unit: "kW" } } });
    gateway = await addGateway(db, "transparent");
    meter = await addMeter(db, gateway, model, { modbusAddress: 1, ...over });
    fleet.fleetChanged();
  };

  beforeAll(async () => {
    ({ drop } = await createTestDatabase("c30"));
    db = (await import("../api/queries/connection")).getDb();
    bus = await import("../api/mqtt/c30-bus");
    frames = await import("../api/mqtt/c30-frames");
    fleet = await import("../api/ingest/fleet");
    loop = await import("../api/mqtt/c30-loop");
    publish = await import("../api/mqtt/publish");
    broker = {
      connected: true,
      options: { protocolVersion: 5 },
      getLastMessageId: () => 1,
      removeOutgoingMessage: () => undefined,
      publish: (topic: string, frame: Buffer, opts: { properties?: { messageExpiryInterval?: number } }, cb: (e?: Error) => void) => {
        sent.push({ topic, frame, expiry: opts.properties?.messageExpiryInterval });
        cb();
        const answer = answerRtu({ 1: device }, frame);
        if (!answer) return;
        if (delay === null) held.push(answer);
        else setTimeout(() => void uplink(answer), delay);
      },
    } as never;
    publish.setPublisher(broker);
  }, 60_000);
  afterAll(async () => {
    publish?.setPublisher(null);
    await drop?.();
  });
  beforeEach(async () => {
    device = new SimDevice();
    sent = [];
    held = [];
    delay = 5;
    await db.delete(c30Requests);
  });

  const read = (start: number, quantity = 2): Parameters<typeof bus.enqueue>[0][number] => ({
    gatewayId: gateway.id, meterId: meter.id, kind: "read", slave: 1, fc: 3, start, quantity,
  });

  it("sends one request at a time, setpoints first, and stores each answer at its address", async () => {
    await plant([f32("voltageL1", 0), f32("energyImportKwh", 50)]);
    setFloat(0, 231.5);
    setFloat(50, 1234);
    delay = 30;
    const { ids } = await bus.enqueue([read(0), read(50)], { batch: true });
    await bus.pump(gateway.id);
    await bus.pump(gateway.id); // asking again changes nothing: the bus is taken
    expect(sent.map((s) => s.frame.readUInt16BE(2))).toEqual([0]);
    await bus.enqueue([{ ...read(300, 1), kind: "write", fc: 6, words: [7] }]);
    const rows = await bus.ended(ids);
    expect(rows.map((r) => r.status)).toEqual(["done", "done"]);
    // The setpoint overtook the second read.
    expect(sent.map((s) => `${s.frame[1]}:${s.frame.readUInt16BE(2)}`)).toEqual(["3:0", "6:300", "3:50"]);
    expect(sent[0]).toMatchObject({ topic: `g2d/${gateway.uid}`, expiry: 1 });
    // Both answers are one sample, not two rows with half of it missing.
    const samples = await stored();
    expect(samples).toHaveLength(1);
    expect(samples[0].valuesJson).toMatchObject({ voltageL1: 231.5, energyImportKwh: 1234 });
  });

  it("lets only one replica send when several try", async () => {
    await plant([f32("voltageL1", 0), f32("voltageL2", 10), f32("voltageL3", 20)]);
    delay = null;
    await bus.enqueue([read(0), read(10), read(20)]);
    await Promise.all(Array.from({ length: 8 }, () => bus.pump(gateway.id)));
    expect(sent).toHaveLength(1);
    expect((await db.select().from(c30Requests).where(eq(c30Requests.inflightGateway, gateway.id))).length).toBe(1);
  });

  it("does not ask for registers that a late answer could be mistaken for", async () => {
    await plant([f32("voltageL1", 0), f32("energyImportKwh", 50)]);
    setFloat(0, 231.5);
    setFloat(50, 1234);
    delay = null; // the answer to the first read is on its way for too long
    const first = await bus.enqueue([read(0)], { batch: true });
    await bus.pump(gateway.id);
    await vi.waitFor(async () => {
      await bus.pump(gateway.id);
      expect((await db.select().from(c30Requests).where(eq(c30Requests.id, first.ids[0])))[0].status).toBe("timeout");
    }, 2000);
    const second = await bus.enqueue([read(50)], { batch: true });
    await bus.pump(gateway.id);
    expect(sent).toHaveLength(1); // same length, another address: it waits
    delay = 5;
    await deliver(); // 231.5 V arrives late, and is still 231.5 V
    const [sample] = await stored();
    expect(sample.valuesJson).toMatchObject({ voltageL1: 231.5 });
    expect(sample.valuesJson).not.toHaveProperty("energyImportKwh");
    await bus.ended(second.ids);
    expect(sent).toHaveLength(2);
    expect((await stored(2))[1].valuesJson).toMatchObject({ energyImportKwh: 1234 });
  });

  it("asks a silent device once per sample, and says why in the command list", async () => {
    await plant([f32("voltageL1", 0), f32("voltageL2", 50), f32("voltageL3", 100)]);
    device.silent = true;
    const [{ id: commandId }] = await db
      .insert(commands)
      .values({ gatewayId: gateway.id, meterId: meter.id, kind: "readNow", payloadHex: "", topic: "", status: "sent" })
      .$returningId();
    const { ids } = await bus.enqueue([{ ...read(0), commandId }, read(50), read(100)], { batch: true });
    await bus.pump(gateway.id);
    const rows = await bus.ended(ids);
    expect(sent).toHaveLength(1);
    expect(rows.map((r) => r.status)).toEqual(["timeout", "failed", "failed"]);
    const [command] = await db.select().from(commands).where(eq(commands.id, commandId));
    expect(command).toMatchObject({ status: "failed", result: "no answer from the device" });
  });

  it("writes, checks and reports refusals like a device on the network", async () => {
    await plant([]);
    const value = await bus.withC30(gateway, meter, async (unit) => {
      await unit.write(6, 300, [41]);
      return (await unit.read(3, 300, 1)).readUInt16BE(0);
    });
    expect(value).toBe(41);
    await bus.withC30(gateway, meter, (unit) => unit.write(16, 310, [1, 2]));
    expect(device.writes.slice(1)).toEqual([{ address: 310, value: 1 }, { address: 311, value: 2 }]);
    device.refuse = () => 3;
    await expect(bus.withC30(gateway, meter, (unit) => unit.write(6, 300, [99]))).rejects.toMatchObject({
      message: expect.stringContaining("value not accepted"),
      modbusCode: 3,
    });
    device.silent = true;
    await expect(bus.withC30(gateway, meter, (unit) => unit.read(3, 300, 1))).rejects.toThrow("Timed out");
  });

  it("does not send a setpoint that an emergency stop has overtaken", async () => {
    await plant([f32("voltageL1", 0)]);
    delay = 100;
    await bus.enqueue([read(0)]);
    await bus.pump(gateway.id); // the bus is taken
    const waiting = bus.withC30(gateway, meter, (unit) => unit.write(6, 300, [40]));
    const zero = bus.withC30(gateway, meter, (unit) => unit.write(6, 300, [0]));
    await db.update(meters).set({ controlLockedAt: new Date() }).where(eq(meters.id, meter.id));
    await expect(waiting).rejects.toThrow("emergency stop");
    await zero;
    expect(device.writes).toEqual([{ address: 300, value: 0 }]);
  });

  it("gives up on what the busy bus could not take in time", async () => {
    await plant([]);
    const { ids } = await bus.enqueue([{ ...read(300, 1), kind: "write", fc: 6, words: [5] }]);
    await db.execute(sql`update c30_requests set send_by = date_sub(now(3), interval 1 second) where id = ${ids[0]}`);
    await bus.pump(gateway.id);
    expect((await bus.ended(ids))[0]).toMatchObject({ status: "failed", error: "the bus was busy — not sent" });
    expect(sent).toHaveLength(0);
  });

  it("fails at once while the broker is away, and sends nothing later", async () => {
    await plant([]);
    publish.setPublisher({ connected: false } as never);
    try {
      await expect(bus.withC30(gateway, meter, (unit) => unit.write(6, 300, [5]))).rejects.toThrow("MQTT broker is not connected");
    } finally {
      publish.setPublisher(broker);
    }
    expect(device.writes).toEqual([]);
  });

  it("carries a person's command, an emergency stop, and a record of both", async () => {
    const { closeLostCommands, executeAndLog } = await import("../api/control/execute");
    const { emergencyStop, releaseStop } = await import("../api/control/stop");
    await plant([]);
    const rows = () => db.select().from(commands).where(eq(commands.meterId, meter.id)).orderBy(commands.id);
    const log = async () => (await rows()).map((c) => [c.controlValue ?? c.kind, c.status, c.origin, c.userId]);

    expect(await executeAndLog(meter, "powerKw", 12, 7)).toMatchObject({ status: "ok" });
    expect(device.registers.get(300)).toBe(12);
    await expect(executeAndLog(meter, "powerKw", 60, 7)).rejects.toThrow("out of range");
    device.refuse = (fc) => (fc === 6 ? 4 : null);
    expect(await executeAndLog(meter, "powerKw", 20, 7)).toMatchObject({ status: "failed", detail: expect.stringContaining("device failure") });
    device.refuse = () => null;
    expect(await log()).toEqual([[12, "ok", null, 7], [60, "failed", null, 7], [20, "failed", null, 7]]);

    expect(await emergencyStop(meter, 8, "smoke")).toEqual({ stopped: true, detail: "powerKw → 0" });
    expect(device.registers.get(300)).toBe(0);
    await expect(executeAndLog(meter, "powerKw", 5, 7)).rejects.toThrow("emergency stop");
    await releaseStop(meter, 9);
    await releaseStop(meter, 9); // there is nothing to release any more
    expect((await executeAndLog(meter, "powerKw", 5, 7)).status).toBe("ok");
    expect((await log()).slice(3)).toEqual([["stop", "ok", null, 8], [0, "ok", "stop", 8], [5, "failed", null, 7], ["release", "ok", null, 9], [5, "ok", null, 7]]);
    expect((await rows())[3]).toMatchObject({ reason: "smoke", result: "powerKw → 0", respondedAt: expect.any(Date) });

    // A server that stopped in the middle leaves a command open; it is closed
    // as failed once nobody can be working on it any more.
    const [{ id }] = await db
      .insert(commands)
      .values({ gatewayId: gateway.id, meterId: meter.id, kind: "control", payloadHex: "-", topic: "-", controlKey: "powerKw", controlValue: 9, userId: 7 })
      .$returningId();
    expect(await closeLostCommands()).toBe(0);
    expect(await closeLostCommands(Date.now() + 6 * 60_000)).toBe(1);
    expect((await db.select().from(commands).where(eq(commands.id, id)))[0]).toMatchObject({ status: "failed", result: expect.stringContaining("may have carried it out") });
  });

  it("reads a device on request, with one line in the command list per block", async () => {
    const { sendReadNow } = await import("../api/mqtt/service");
    await plant([f32("voltageL1", 0), f32("energyImportKwh", 50)]);
    setFloat(0, 229);
    expect(await sendReadNow(gateway, meter.id)).toEqual({ parts: 2, answered: 2 });
    expect((await stored())[0].valuesJson).toMatchObject({ voltageL1: 229, energyImportKwh: 0 });
    const list = () => db.select().from(commands).where(eq(commands.meterId, meter.id)).orderBy(commands.id);
    expect((await list()).map((c) => [c.kind, c.status, c.reqSlave, c.reqFc, c.reqStart, c.reqQuantity])).toEqual([
      ["readNow", "ok", 1, 3, 0, 2],
      ["readNow", "ok", 1, 3, 50, 2],
    ]);
    device.refuse = (_fc, start) => (start === 50 ? 2 : null);
    expect(await sendReadNow(gateway, meter.id)).toEqual({ parts: 2, answered: 1 });
    expect((await list()).at(-1)).toMatchObject({ status: "failed", result: expect.stringContaining("no such register") });
    device.silent = true;
    await expect(sendReadNow(gateway, meter.id)).rejects.toThrow("no answer from the device");
  });

  it("polls each device at its interval, and leaves alone one that does not answer for longer", async () => {
    await db.delete(meters); // the loop looks after every device there is
    await plant([f32("voltageL1", 0)], { pollIntervalSec: 5 });
    setFloat(0, 230);
    const polls = () => sent.length;
    const t0 = Date.now();
    await loop.c30Tick(t0);
    await loop.c30Tick(t0 + 5_000);
    expect(polls()).toBe(1);
    expect((await stored())[0].valuesJson).toMatchObject({ voltageL1: 230 });
    await loop.c30Tick(t0 + 7_000); // not due yet
    expect(polls()).toBe(1);
    device.silent = true;
    await loop.c30Tick(t0 + 10_000);
    expect(polls()).toBe(2);
    await vi.waitFor(async () => {
      await bus.pump(gateway.id);
      expect(await db.$count(c30Requests, eq(c30Requests.status, "timeout"))).toBe(1);
    }, 2000);
    await loop.c30Tick(t0 + 15_000); // tried again, then after 10 s, 20 s, …
    await vi.waitFor(async () => {
      await bus.pump(gateway.id);
      expect(await db.$count(c30Requests, eq(c30Requests.status, "timeout"))).toBe(2);
    }, 2000);
    await loop.c30Tick(t0 + 20_000);
    expect(polls()).toBe(3);
  });

  it("does not take input registers for holding registers at the same addresses", async () => {
    await plant([u16("socPercent", 0), { ...u16("bmsStatusCode", 0), functionCode: 4 }]);
    device.registers.set(0, 42);
    for (const fc of [3, 4] as const) {
      const { ids } = await bus.enqueue([{ ...read(0, 1), fc }], { batch: true });
      await bus.pump(gateway.id);
      await bus.ended(ids);
    }
    expect((await stored(2)).map((s) => s.valuesJson)).toEqual([{ socPercent: 42 }, { bmsStatusCode: 42 }]);
  });

  /** An answer to a read that the platform did not send. */
  const unsolicited = (data: Buffer): Buffer => {
    const module = new SimDevice();
    for (let i = 0; i < data.length / 2; i++) module.registers.set(i, data.readUInt16BE(i * 2));
    return answerRtu({ 1: module }, buildReadRequest(1, 3, 0, data.length / 2))!;
  };

  it("stores a frame nobody asked for when only one block has that length, and then stops polling", async () => {
    await plant([f32("voltageL1", 0), f32("voltageL2", 2), f32("voltageL3", 4), u16("statusCode", 100)]);
    const data = Buffer.alloc(12);
    [231.5, 230, 229.5].forEach((v, i) => data.writeFloatBE(v, i * 4));
    expect(await uplink(unsolicited(data))).toEqual({ decoded: true });
    expect((await stored())[0].valuesJson).toMatchObject({ voltageL1: 231.5, voltageL3: 229.5 });
    const now = Date.now();
    expect(loop.reportsByItself(await loadMeter(db, meter.id), now)).toBe(true);
    expect(loop.reportsByItself(await loadMeter(db, meter.id), now + 10 * 60_000)).toBe(false);
  });

  it("drops a frame that could be two blocks, or none", async () => {
    await plant([u16("statusCode", 0), u16("faultCode", 50)]);
    expect(await uplink(unsolicited(Buffer.alloc(2)))).toEqual({ decoded: false, problem: { reason: "ambiguous", address: 1 } });
    expect(await uplink(unsolicited(Buffer.alloc(20)))).toEqual({ decoded: false, problem: { reason: "noMatch", address: 1 } });
    const damaged = unsolicited(Buffer.alloc(2));
    damaged[3] ^= 1;
    expect(await uplink(damaged)).toEqual({ decoded: false, problem: { reason: "damaged" } });
    expect(await db.select().from(telemetry).where(eq(telemetry.meterId, meter.id))).toEqual([]);
  });
});
