// What devices send, on its way into the platform: nothing of it is lost while
// the database is away or hangs, every sample has its own time, and what a
// gateway sends wrongly is found out. With a real database, whose line is
// interrupted.
import { mkdtempSync, rmSync } from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { asc, eq } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { alarmBreachState, alarmRules, alarms, deviceProfiles, deviceRegistrations, deviceValues, gateways, meters, telemetry } from "@db/schema";
import type { Gateway, Meter } from "@db/schema";
import type { RegisterDef } from "@contracts/modbus";
import { createTestDatabase, MYSQL_TEST_URL } from "./helpers/database";
import { Line } from "./helpers/line";
import { addGateway, addMeter, addProfile, loadMeter } from "./helpers/plant";
import { answerRtu, serveTcp, SimDevice } from "./helpers/sim-device";
import { buildReadRequest } from "../api/modbus";

const SECOND = 1000;
const MIN = 60 * SECOND;
const HOUR = 60 * MIN;

const register = (key: string, address: number, over: Partial<RegisterDef> = {}): RegisterDef => ({ key, label: key, address, functionCode: 3, type: "u16", scale: 1, unit: "", ...over });
const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

describe.skipIf(!MYSQL_TEST_URL)("what devices send", () => {
  let drop: () => Promise<void>;
  let line: Line;
  let wal: string;
  let db: ReturnType<(typeof import("../api/queries/connection"))["getDb"]>;
  let uplink: typeof import("../api/mqtt/uplink");
  let frames: typeof import("../api/mqtt/c30-frames");
  let fleet: typeof import("../api/ingest/fleet");
  let provision: typeof import("../api/ingest/provision");
  let writer: ReturnType<(typeof import("../api/telemetry"))["getTelemetryWriter"]>;
  let ruleWatch: (typeof import("../api/alarms/rules"))["ruleWatch"];
  let complaints: string[];

  beforeAll(async () => {
    ({ drop } = await createTestDatabase("ingest"));
    line = await Line.to(process.env.DATABASE_URL!);
    process.env.DATABASE_URL = line.url(process.env.DATABASE_URL!);
    wal = mkdtempSync(path.join(os.tmpdir(), "ingest-"));
    process.env.TELEMETRY_WAL_DIR = wal;
    process.env.TELEMETRY_FLUSH_MS = "20";
    process.env.MODBUS_TIMEOUT_MS = "300";
    db = (await import("../api/queries/connection")).getDb();
    uplink = await import("../api/mqtt/uplink");
    frames = await import("../api/mqtt/c30-frames");
    fleet = await import("../api/ingest/fleet");
    provision = await import("../api/ingest/provision");
    writer = (await import("../api/telemetry")).getTelemetryWriter();
    ({ ruleWatch } = await import("../api/alarms/rules"));
  }, 60_000);
  afterAll(async () => {
    await writer?.drain(1000);
    await line?.close();
    await drop?.();
    if (wal) rmSync(wal, { recursive: true, force: true });
  });

  let t0: number;
  beforeEach(async () => {
    complaints = [];
    for (const how of ["warn", "error"] as const) vi.spyOn(console, how).mockImplementation((...args: unknown[]) => void complaints.push(args.map(String).join(" ")));
    vi.spyOn(console, "log").mockImplementation(() => undefined);
    vi.useFakeTimers({ toFake: ["Date"] });
    t0 = Math.floor(Date.now() / SECOND) * SECOND;
    vi.setSystemTime(t0);
    for (const table of [alarms, alarmRules, alarmBreachState, telemetry, deviceValues, meters, gateways, deviceProfiles]) await db.delete(table);
    await addProfile(db, "PEM3000");
    changed();
  });
  afterEach(async () => {
    await line.mend();
    await writer.flush();
    vi.useRealTimers();
    vi.restoreAllMocks();
    delete process.env.MQTT_AUTO_PROVISION;
    delete process.env.MQTT_DEFAULT_ORG_ID;
  });

  /** Changed from here, past the routers. */
  const changed = () => {
    fleet.fleetChanged();
    ruleWatch.forgetRules();
  };
  const plant = async (devices = 3, model = "PEM3000", gatewayOver: Partial<Gateway> = {}): Promise<{ gateway: Gateway; devices: Meter[] }> => {
    const gateway = await addGateway(db, "json");
    if (Object.keys(gatewayOver).length > 0) await db.update(gateways).set(gatewayOver).where(eq(gateways.id, gateway.id));
    const added: Meter[] = [];
    for (let address = 1; address <= devices; address++) added.push(await addMeter(db, gateway, model, { modbusAddress: address }));
    changed();
    await fleet.fleet();
    return { gateway: (await db.select().from(gateways).where(eq(gateways.id, gateway.id)))[0], devices: added };
  };
  const send = (gateway: Gateway, message: unknown, arrived = Date.now()) => uplink.handleUplink(`site/${gateway.uid}`, Buffer.from(typeof message === "string" ? message : JSON.stringify(message)), arrived);
  const samples = async (meterId: number) => {
    // An attempt from before the line was mended may still have to fail.
    await vi.waitFor(async () => {
      await writer.flush();
      expect(writer.stats.queueLength).toBe(0);
    }, 5000);
    return (await db.select().from(telemetry).where(eq(telemetry.meterId, meterId)).orderBy(asc(telemetry.ts), asc(telemetry.id))).map((r): Record<string, number> => ({ after: (r.ts.getTime() - t0) / SECOND, ...(r.valuesJson as Record<string, number>) }));
  };
  const newestOf = async (meterId: number) => (await import("../api/telemetry/measured")).newestOf([meterId]).then((all) => all.get(meterId));
  /** One sample of each of them. */
  const everybody = (devices: Meter[], P: number) => devices.map((m) => ({ addr: m.modbusAddress, data: { P } }));

  describe("while the database is away", () => {
    it("is kept, and stored afterwards with the time it came", async () => {
      const { gateway, devices } = await plant();
      await send(gateway, everybody(devices, 0));
      await line.cut();
      for (let i = 1; i <= 9; i++) {
        vi.setSystemTime(t0 + i * 10 * SECOND);
        await send(gateway, everybody(devices, i));
      }
      await line.mend();
      vi.setSystemTime(t0 + 100 * SECOND);
      await send(gateway, everybody(devices, 10));
      for (const m of devices) {
        expect(await samples(m.id)).toEqual(Array.from({ length: 11 }, (_, i) => ({ after: i * 10, activePowerKw: i })));
      }
      // Said, but not at every message.
      expect(complaints.filter((c) => c.includes("the list of gateways and devices cannot be read"))).toHaveLength(1);
      expect(complaints.length).toBeLessThan(10);
    });

    it("is kept at once when the database hangs", async () => {
      const { gateway, devices } = await plant();
      await send(gateway, everybody(devices, 0));
      await writer.flush();
      const waiting = () => writer.stats.queueLength;
      line.hang();
      const first = send(gateway, everybody(devices, 1));
      await wait(50);
      expect(waiting()).toBe(3);
      vi.setSystemTime(t0 + 40 * SECOND); // what is known is to be read again
      const second = send(gateway, everybody(devices, 2));
      await wait(2_500);
      expect(waiting()).toBe(6);
      const third = send(gateway, everybody(devices, 3)); // and this one does not wait for that
      await wait(50);
      expect(waiting()).toBe(9);
      await line.mend();
      await Promise.all([first, second, third]);
      for (const m of devices) expect((await samples(m.id)).map((s) => [s.after, s.activePowerKw])).toEqual([[0, 0], [0, 1], [40, 2], [40, 3]]);
    });

    it("keeps out nothing but what needs the database", async () => {
      const { gateway, devices } = await plant(2);
      await line.cut();
      const unknown = { addr: 77, data: { P: 1 } };
      await expect(send(gateway, [unknown, ...everybody(devices, 5)])).rejects.toThrow();
      await line.mend();
      for (const m of devices) expect(await samples(m.id)).toEqual([{ after: 0, activePowerKw: 5 }]);
      await send(gateway, [unknown]);
      expect(await db.$count(meters, eq(meters.gatewayId, gateway.id))).toBe(3);
    });

    it("raises its alarm when it is back, for as long as it has lasted", async () => {
      const { gateway, devices: [steady, brief] } = await plant(2);
      await db.insert(alarmRules).values({ name: "Overvoltage", metric: "voltageL1", operator: "gt", threshold: 253, durationSec: 45, severity: "warning", orgId: 1 });
      changed();
      const voltages = (a: number, b: number) => send(gateway, [{ addr: 1, data: { U1: a } }, { addr: 2, data: { U1: b } }]);
      await voltages(240, 240);
      await line.cut();
      for (const [after, a, b] of [[10, 255, 255], [20, 256, 240], [30, 255, 255], [40, 255, 240]]) {
        vi.setSystemTime(t0 + after * SECOND);
        await voltages(a, b);
      }
      await line.mend();
      vi.setSystemTime(t0 + 50 * SECOND);
      await voltages(255, 255);
      expect(await db.select().from(alarms)).toEqual([]);
      vi.setSystemTime(t0 + 56 * SECOND);
      await voltages(257, 255);
      // One since 10 s, the other, which was all right in between, since 50 s.
      expect(await db.select().from(alarms)).toMatchObject([{ meterId: steady.id, message: "Overvoltage: Voltage L1 is 257 V, above 253 V for 45 s" }]);
      vi.setSystemTime(t0 + 96 * SECOND);
      await voltages(240, 255);
      expect((await db.select().from(alarms).orderBy(alarms.id)).map((a) => [a.meterId, a.status])).toEqual([[steady.id, "resolved"], [brief.id, "active"]]);
    });

    it("does not make anybody look silent afterwards", async () => {
      const { offlineSweep } = await import("../api/alarms/offline");
      const { writeSeen } = await import("../api/ingest/liveness");
      const { gateway, devices } = await plant(2);
      const sweep = () => offlineSweep({ json: t0 - HOUR, transparent: null, tcp: null });
      await send(gateway, everybody(devices, 1));
      await writeSeen();
      await sweep();
      await line.cut();
      for (let after = 30; after <= 300; after += 30) {
        vi.setSystemTime(t0 + after * SECOND);
        await send(gateway, everybody(devices, 1));
        await expect(sweep()).rejects.toThrow();
      }
      await line.mend();
      await sweep(); // before the other replica, or this one, could write whom it has heard
      expect(await db.select().from(alarms)).toEqual([]);
      await writeSeen();
      expect((await db.select().from(meters)).map((m) => [m.status, (m.lastSeenAt!.getTime() - t0) / SECOND])).toEqual([["online", 300], ["online", 300]]);
      // Who is silent from then on is found out as always.
      vi.setSystemTime(t0 + 300 * SECOND + 160 * SECOND);
      await sweep();
      expect((await db.select().from(alarms)).map((a) => a.metric)).toEqual(["gatewayOffline"]);
    });

    it("is read on from devices on the network, in the same rhythm", async () => {
      vi.useRealTimers();
      const { refreshDevices, pollingSince, getPollerStatus } = await import("../api/poller/service");
      const battery = new SimDevice();
      battery.registers.set(0, 42);
      battery.refuse = (_fc, start) => (start === 50 ? 2 : null);
      const server = await serveTcp({ 1: battery });
      await addProfile(db, "NET", { registerMap: [register("socPercent", 0, { max: 100 }), register("faultCode", 50)] });
      const gateway = await addGateway(db, "tcp");
      const device = await addMeter(db, gateway, "NET", { id: 20_000, host: "127.0.0.1", port: server.port, unitId: 1, pollIntervalSec: 1 });
      changed();
      const polls = () => battery.requests.filter((r) => r === "3:0").length;
      try {
        await refreshDevices();
        await vi.waitFor(() => expect(polls()).toBeGreaterThanOrEqual(2), 5000);
        const since = pollingSince();
        await line.cut();
        const before = polls();
        await wait(1500);
        await refreshDevices(); // it cannot be told who polls: who did goes on
        expect(pollingSince()).toBe(since);
        await wait(1700);
        expect(polls() - before).toBeGreaterThanOrEqual(3);
        await line.mend();
        await wait(1000);
        await refreshDevices();
        expect(getPollerStatus().devices).toMatchObject([{ id: device.id, failures: 0, lastError: expect.stringContaining("registers 50–50") }]);
        // Another replica has taken over.
        await db.execute("UPDATE leader_leases SET holder = 'another', expires_at = TIMESTAMPADD(HOUR, 1, CURRENT_TIMESTAMP)");
        await refreshDevices();
        expect(pollingSince()).toBeNull();
        const made = polls();
        await wait(1200);
        expect(polls()).toBe(made);

        t0 = 0;
        const times = (await samples(device.id)).map((s) => s.after);
        expect(times).toHaveLength(made);
        expect((times.at(-1)! - times[0]) / (times.length - 1)).toBeCloseTo(1, 0);
        expect(await newestOf(device.id)).toMatchObject({ readings: { socPercent: { value: 42 } }, rejected: { faultCode: { reason: "refused", value: null } } });
      } finally {
        await server.close();
        await db.execute("DELETE FROM leader_leases");
      }
    });
  });

  describe("through a transparent gateway", () => {
    const answer = (fc: 3 | 4, words: number[], slave = 1): Buffer => {
      const module = new SimDevice();
      words.forEach((w, i) => module.registers.set(i, w));
      return answerRtu({ [slave]: module }, buildReadRequest(slave, fc, 0, words.length))!;
    };
    const c30 = async (registers: RegisterDef[], over: Partial<Meter> = {}) => {
      await addProfile(db, "C", { registerMap: registers });
      const gateway = await addGateway(db, "transparent");
      const device = await addMeter(db, gateway, "C", { modbusAddress: 1, ...over });
      changed();
      await fleet.fleet();
      return { gateway, device };
    };

    it("is known by its length while nothing can be looked up, unless it is very short", async () => {
      const six = ["voltageL1", "voltageL2", "voltageL3", "currentL1", "currentL2", "currentL3"];
      const { gateway, device } = await c30([...six.map((key, i) => register(key, i)), register("faultCode", 100)]);
      await line.cut();
      const arrived = t0 - 5 * SECOND;
      expect(await frames.handleC30Frame(gateway, answer(3, [231, 232, 233, 1, 2, 3]), arrived)).toEqual({ decoded: true });
      // One register may be the answer to a setpoint that is read back.
      await expect(frames.handleC30Frame(gateway, answer(3, [7]))).rejects.toThrow();
      await line.mend();
      expect(await samples(device.id)).toEqual([{ after: -5, voltageL1: 231, voltageL2: 232, voltageL3: 233, currentL1: 1, currentL2: 2, currentL3: 3 }]);
    });

    it("is read at the addresses of its own unit, and by the function that was asked", async () => {
      // Strings of a battery: the third unit has its registers 3000 further on.
      const stride = { addressStride: { firstUnit: 2, stride: 3000 } };
      const input = { functionCode: 4 as const, ...stride };
      const { gateway, device } = await c30([register("bmsStatusCode", 100, input), register("maxChargePowerKw", 101, { ...input, scale: 0.1 }), register("socPercent", 100, stride), register("sohPercent", 101, stride)], { modbusAddress: 3 });
      expect(await frames.handleC30Frame(gateway, answer(4, [9, 999], 3))).toEqual({ decoded: true });
      expect(await frames.handleC30Frame(gateway, answer(3, [55, 98], 3))).toEqual({ decoded: true });
      expect(await samples(device.id)).toEqual([{ after: 0, bmsStatusCode: 9, maxChargePowerKw: 99.9 }, { after: 0, socPercent: 55, sohPercent: 98 }]);
    });
  });

  describe("with a time of its own", () => {
    const at = (after: number) => (t0 + after * SECOND) / SECOND;
    const sent = (after: number, P = 1) => ({ v: 1, ts: at(after), devices: [{ address: 1, values: { activePowerKw: P } }] });
    const clockOf = async (gateway: Gateway) => (await db.select().from(gateways).where(eq(gateways.id, gateway.id)))[0].clockAheadSec;

    it("is from then when it has waited in its gateway, and raises no alarm", async () => {
      const { gateway, devices: [device] } = await plant(1, "PEM3000", { clockAheadSec: 0 });
      await db.insert(alarmRules).values({ name: "Load", metric: "activePowerKw", operator: "gt", threshold: 100, severity: "warning", orgId: 1 });
      changed();
      await send(gateway, { v: 1, devices: [{ address: 1, values: [{ ts: at(-1800), values: { activePowerKw: 500 } }, { ts: at(-900), values: { activePowerKw: 90 } }, { ts: at(0), values: { activePowerKw: 80 } }] }] });
      expect((await samples(device.id)).map((s) => [s.after, s.activePowerKw])).toEqual([[-1800, 500], [-900, 90], [0, 80]]);
      expect(await db.select().from(alarms)).toEqual([]);
      expect((await newestOf(device.id))!.readings.activePowerKw).toEqual({ value: 80, at: t0 });
    });

    it("is corrected by what its clock is wrong, which is shown", async () => {
      const { gateway, devices: [device] } = await plant(1);
      for (let i = 0; i < 7; i++) {
        vi.setSystemTime(t0 + i * MIN);
        await send(gateway, sent(i * 60 + 7200, i)); // the clock is two hours ahead
        await wait(20);
      }
      await vi.waitFor(async () => expect(await clockOf(gateway)).toBe(7200));
      vi.setSystemTime(t0 + 20 * MIN);
      await send(gateway, sent(15 * 60 + 7200, 99)); // and this one has waited for five minutes
      const stored = await samples(device.id);
      expect(stored.map((s) => s.after)).toEqual([0, 60, 120, 180, 240, 300, 360, 900]);
      expect(stored.at(-1)!.activePowerKw).toBe(99);
    });
  });

  describe("and cannot be used", () => {
    const lastProblem = async (gateway: Gateway) => {
      const { problemOf } = await import("../api/ingest/condition");
      const [row] = await db.select().from(gateways).where(eq(gateways.id, gateway.id));
      return problemOf(row, await db.select().from(meters).where(eq(meters.gatewayId, gateway.id)));
    };

    it("is said on the page of its gateway, for as long as it matters", async () => {
      const { gateway } = await plant(1);
      await send(gateway, "Hello, here I am");
      await vi.waitFor(async () => expect(await lastProblem(gateway)).toEqual({ at: t0, reason: "notJson", bytes: 16 }));
      // Values come as well: then it is a message about the gateway itself.
      const { writeSeen } = await import("../api/ingest/liveness");
      vi.setSystemTime(t0 + MIN);
      await send(gateway, [{ addr: 1, data: { P: 1 } }]);
      await writeSeen();
      expect(await lastProblem(gateway)).toBeNull();
      vi.setSystemTime(t0 + 3 * MIN);
      await send(gateway, { uptime: 12 });
      await wait(50);
      expect(await lastProblem(gateway)).toBeNull();
      vi.setSystemTime(t0 + 3 * HOUR);
      await send(gateway, { uptime: 13 });
      await vi.waitFor(async () => expect(await lastProblem(gateway)).toMatchObject({ at: t0 + 3 * HOUR, reason: "empty" }));
    });

    it("is said for the device whose profile does not fit", async () => {
      await addProfile(db, "C", { registerMap: [register("socPercent", 0)] });
      const gateway = await addGateway(db, "transparent");
      await addMeter(db, gateway, "C", { modbusAddress: 1 });
      changed();
      const module = new SimDevice();
      const frame = answerRtu({ 1: module }, buildReadRequest(1, 3, 0, 20))!;
      await uplink.handleUplink(`d2g/${gateway.uid}`, frame);
      await vi.waitFor(async () => expect(await lastProblem(gateway)).toEqual({ at: t0, reason: "noMatch", address: 1, bytes: 45 }));
      vi.setSystemTime(t0 + 3 * HOUR); // no more of them: it has been seen to
      expect(await lastProblem(gateway)).toBeNull();
    });

    it("is not stored as a number, and the last one is not taken for it", async () => {
      await addProfile(db, "BESS", { deviceType: "bess", registerMap: [register("socPercent", 0, { min: 0, max: 100 }), register("cyclesCount", 1)] });
      const { gateway, devices: [device] } = await plant(1, "BESS");
      await send(gateway, { addr: 1, data: { socPercent: 50, cyclesCount: 7 } });
      vi.setSystemTime(t0 + 10 * SECOND);
      await send(gateway, { addr: 1, data: { socPercent: 3200, cyclesCount: "" } });
      expect(await samples(device.id)).toEqual([{ after: 0, socPercent: 50, cyclesCount: 7 }]);
      const before = { at: t0 };
      const now = { at: t0 + 10 * SECOND };
      expect(await newestOf(device.id)).toEqual({
        readings: { socPercent: { ...before, value: 50 }, cyclesCount: { ...before, value: 7 } },
        rejected: { socPercent: { ...now, reason: "range", value: 3200 }, cyclesCount: { ...now, reason: "none", value: null } },
      });
      vi.setSystemTime(t0 + 20 * SECOND);
      await send(gateway, { addr: 1, data: { socPercent: 51 } });
      expect(Object.keys((await (await samples(device.id), newestOf(device.id)))!.rejected)).toEqual(["cyclesCount"]);
      const { writeSeen } = await import("../api/ingest/liveness");
      await writeSeen();
      expect(await loadMeter(db, device.id)).toMatchObject({ status: "online" }); // it has answered all along
    });
  });

  describe("from somebody new", () => {
    const all = async () => (await db.select().from(gateways).orderBy(gateways.id)).map((g) => [g.uid, g.model, g.orgId]);
    const from = (uid: string, topic = `matis/gateway/pVariable/${uid}`) => uplink.handleUplink(topic, Buffer.from(JSON.stringify({ addr: 1, model: "PEM3000", data: { P: 3 } })));

    it("adds the gateway and the device once, however many messages come at the same time", async () => {
      await db.delete(deviceRegistrations);
      await db.insert(deviceRegistrations).values({ uid: "NEW-1", orgId: 4 });
      changed();
      await Promise.all(Array.from({ length: 12 }, () => from("NEW-1")));
      await from("NEW-2");
      expect(await all()).toEqual([["NEW-1", "G30", 4], ["NEW-2", "G30", null]]);
      const added = await db.select().from(meters).orderBy(meters.id);
      expect(added.map((m) => [m.model, m.modbusAddress, m.orgId, m.status])).toEqual([["PEM3000", 1, 4, "online"], ["PEM3000", 1, null, "online"]]);
      expect(await samples(added[0].id)).toHaveLength(12);
      expect((await db.select().from(deviceRegistrations))[0].gatewayId).toBe(added[0].gatewayId);
    });

    it("is ignored when it can be no gateway, or nobody is to be added", async () => {
      await from("x");
      await from("direct-tcp-1");
      await from("with space");
      await from("NEW-3", "g2d/NEW-3"); // what the platform sends itself
      process.env.MQTT_AUTO_PROVISION = "0";
      await from("NEW-4");
      await from("NEW-4");
      expect(await all()).toEqual([]);
      expect(complaints.filter((c) => c.includes("NEW-4"))).toHaveLength(1);
    });

    it("leaves no device behind whose gateway is deleted at that moment", async () => {
      const { removeGateway } = await import("../api/orgs/removal");
      for (let i = 0; i < 8; i++) {
        const { gateway } = await plant(0);
        const arriving = [1, 2, 3].map((address) => provision.deviceFor(gateway, address));
        if (i % 2) await wait(i);
        await Promise.all([removeGateway(gateway, { userId: null, force: true }), ...arriving]);
        expect(await db.$count(meters, eq(meters.gatewayId, gateway.id))).toBe(0);
        expect(await provision.deviceFor(gateway, 9)).toBeNull();
      }
    });
  });

  describe("is understood by what is known", () => {
    it("also by what was changed on another replica, half a minute later", async () => {
      const { gateway, devices: [device] } = await plant(1);
      const nameOf = async () => (await fleet.fleet()).devices.get(device.id)?.name;
      await db.update(meters).set({ name: "New name" }).where(eq(meters.id, device.id));
      expect(await nameOf()).toBe(device.name);
      vi.setSystemTime(t0 + 31 * SECOND);
      expect(await nameOf()).toBe("New name");
      // From here: at once, even if it is being read at this moment.
      vi.setSystemTime(t0 + 62 * SECOND);
      const reading = fleet.fleet();
      await db.update(meters).set({ name: "Newest" }).where(eq(meters.id, device.id));
      changed();
      expect(await nameOf()).toBe("Newest");
      await reading;
      expect(await nameOf()).toBe("Newest");
      expect((await fleet.fleet()).gateways.get(gateway.uid)?.id).toBe(gateway.id);
    });
  });

  it("is not taken from what the broker has kept from before", async () => {
    vi.useRealTimers();
    const { Aedes } = await import("aedes");
    const mqtt = (await import("mqtt")).default;
    const broker = await Aedes.createBroker();
    const server = net.createServer(broker.handle);
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const { port } = server.address() as net.AddressInfo;
    const { gateway, devices: [device] } = await plant(1);
    const sender = await mqtt.connectAsync(`mqtt://127.0.0.1:${port}`);
    const say = (P: number, retain: boolean) => sender.publishAsync(`matis/gateway/pVariable/${gateway.uid}`, JSON.stringify({ addr: 1, data: { P } }), { retain, qos: 1 });
    await say(666, true);
    process.env.MQTT_EMBEDDED_PORT = String(port);
    const { startMqttService, getMqttStatus } = await import("../api/mqtt/service");
    const service = startMqttService();
    try {
      await vi.waitFor(() => expect(getMqttStatus()).toMatchObject({ subscribed: true }), 5000);
      await say(1, false);
      await say(2, true); // to those who listen it comes as news
      await vi.waitFor(async () => expect((await samples(device.id)).map((s) => s.activePowerKw)).toEqual([1, 2]), 5000);
    } finally {
      await service.client?.endAsync(true);
      await sender.endAsync(true);
      await new Promise((resolve) => broker.close(() => resolve(undefined)));
      await new Promise((resolve) => server.close(resolve));
    }
  });
});
