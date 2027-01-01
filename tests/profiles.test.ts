// Device profiles: whose they are, and that nothing is changed under a device
// that is running.
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { and, eq } from "drizzle-orm";
import { deviceProfiles, emsDeviceState, gateways, meters } from "@db/schema";
import type { DeviceProfile, Gateway, Meter, User } from "@db/schema";
import type { RegisterDef } from "@contracts/modbus";
import { createTestDatabase, MYSQL_TEST_URL } from "./helpers/database";
import { addGateway, addMeter, addProfile, addSite, loadMeter } from "./helpers/plant";
import { serveTcp, SimDevice, type SimServer } from "./helpers/sim-device";
import { addOrg, addUser, as } from "./helpers/tenants";

process.env.MODBUS_TIMEOUT_MS = "300";

const CSV = "key,address,fc,type,scale,unit,writable,min,max,description\nsocPercent,10,3,u16,0.1,%,false,,,State of charge";
const IMPORT = { csv: CSV, label: "A battery", sourceDocument: "Modbus map, rev. 2" };
const REGISTERS: RegisterDef[] = [
  { key: "socPercent", label: "SoC", address: 10, functionCode: 3, type: "u16", scale: 0.1, unit: "%" },
  { key: "batteryPowerKw", label: "Power", address: 11, functionCode: 3, type: "i16", scale: 0.1, unit: "kW" },
  { key: "dcVoltage", label: "Voltage", address: 12, functionCode: 3, type: "u16", scale: 0.1, unit: "V" },
];
const POWER = "chargeDischargePowerKw";

describe.skipIf(!MYSQL_TEST_URL)("device profiles", () => {
  let db: ReturnType<(typeof import("../api/queries/connection"))["getDb"]>;
  let drop: () => Promise<void>;
  let execute: typeof import("../api/control/execute");
  let provision: typeof import("../api/ingest/provision");
  let fleetChanged: () => void;
  let boss: User;

  interface Side {
    org: number;
    site: number;
    gateway: Gateway;
    engineer: User;
  }
  let a: Side;
  let b: Side;
  const side = async (): Promise<Side> => {
    const org = await addOrg(db);
    const site = await addSite(db, "UTC", org);
    return { org, site, gateway: await addGateway(db, "json", site, org), engineer: await addUser(db, org, "engineer") };
  };
  const byModel = async (model: string): Promise<DeviceProfile> =>
    (await db.select().from(deviceProfiles).where(eq(deviceProfiles.model, model)))[0];

  beforeAll(async () => {
    process.env.TELEMETRY_WAL_DIR = "off";
    ({ drop } = await createTestDatabase("profiles"));
    db = (await import("../api/queries/connection")).getDb();
    execute = await import("../api/control/execute");
    provision = await import("../api/ingest/provision");
    ({ fleetChanged } = await import("../api/ingest/fleet"));
    boss = await addUser(db, await addOrg(db, "Platform"), "admin", { isSuperadmin: true });
  }, 60_000);
  afterAll(() => drop?.());
  beforeEach(async () => {
    for (const table of [meters, gateways, deviceProfiles, emsDeviceState]) await db.delete(table);
    fleetChanged();
    await addProfile(db, "PEM3000");
    await addProfile(db, "BESS", {
      deviceType: "bess",
      brand: "Maker",
      registerMap: REGISTERS,
      controllable: { [POWER]: { address: 50, min: -60, max: 60, unit: "kW" } },
      faultCodes: [{ code: 1, text: "Fault" }],
      watchdog: { key: POWER, value: 0, intervalMs: 1000, deviceTimeoutMs: 9000 },
      dischargePositive: false,
      verifiedBy: boss.id,
      verifiedAt: new Date("2026-05-01T08:00:00Z"),
      verifiedNotes: "Serial 1",
    });
    [a, b] = [await side(), await side()];
  });

  describe("whose they are", () => {
    it("imported by an organisation they are its own, and nobody else learns of them", async () => {
      const [own, other, platform] = [await as(a.engineer), await as(b.engineer), await as(boss)];
      const mine = await own.profiles.importCsv({ ...IMPORT, model: "X100" });
      const theirs = await other.profiles.importCsv({ ...IMPORT, model: "X100" }); // the same name is no clash
      const shared = await platform.profiles.importCsv({ ...IMPORT, model: "X100" });
      await expect(own.profiles.importCsv({ ...IMPORT, model: "X100" })).rejects.toThrow('There already is a profile with the name "X100"');
      await expect(own.profiles.importCsv({ ...IMPORT, model: `X100@${b.org}` })).rejects.toThrow('cannot contain \\"@\\"');

      const seen = async (caller: typeof own) =>
        (await caller.profiles.list()).filter((p) => p.name === "X100").map((p) => [p.id, p.own, p.mayChange, p.orgId]);
      expect(await seen(own)).toEqual(expect.arrayContaining([[shared.id, false, false, null], [mine.id, true, true, a.org]]));
      expect(await seen(own)).toHaveLength(2);
      expect(await seen(platform)).toHaveLength(3);
      expect((await platform.profiles.list()).find((p) => p.id === theirs.id)).toMatchObject({ orgName: expect.any(String), mayChange: true });
      expect((await own.profiles.exportCsv({ id: mine.id })).filename).toBe("X100.csv");
    });

    it("the shared library is changed by the platform administrator only", async () => {
      const { id } = await byModel("BESS");
      const own = await as(a.engineer);
      const device = await addMeter(db, a.gateway, "BESS");
      const attempts = [
        () => own.profiles.updateMap({ id, registerMap: REGISTERS }),
        () => own.profiles.updateVerification({ id, allowUnverifiedControl: true }),
        () => own.profiles.completeBenchVerification({ profileId: id, firmwareVersion: "", serial: "", testedNotes: "" }),
        () => own.profiles.verifySign({ profileId: id, deviceId: device.id, discharging: true }),
        () => own.profiles.remove({ id }),
      ];
      for (const attempt of attempts) await expect(attempt()).rejects.toMatchObject({ code: "FORBIDDEN", message: expect.stringContaining("Make your own copy") });
      const platform = await as(boss);
      expect(await platform.profiles.updateMap({ id, registerMap: REGISTERS, label: "Better" })).toMatchObject({ label: "Better" });
    });

    it("somebody else's one is not there at all", async () => {
      const { id, model } = await (await as(b.engineer)).profiles.importCsv({ ...IMPORT, model: "SECRET" });
      const own = await as(a.engineer);
      const device = await addMeter(db, a.gateway, "BESS");
      const attempts = [
        () => own.profiles.updateMap({ id, registerMap: REGISTERS }),
        () => own.profiles.updateVerification({ id, verificationStatus: "field_verified" }),
        () => own.profiles.copy({ id, name: "Mine" }),
        () => own.profiles.exportCsv({ id }),
        () => own.profiles.verifyRead({ profileId: id, deviceId: device.id }),
        () => own.profiles.remove({ id }),
      ];
      for (const attempt of attempts) await expect(attempt()).rejects.toMatchObject({ code: "NOT_FOUND" });
      const refused = 'There is no device profile "SECRET"';
      await expect(own.meters.create({ name: "x", model, gatewayId: a.gateway.id, modbusAddress: 5 })).rejects.toThrow(refused);
      await expect(own.meters.update({ id: device.id, model })).rejects.toThrow(refused);
      await expect(own.meters.testConnection({ model, gatewayId: a.gateway.id })).rejects.toThrow(refused);
      // Nor can the platform administrator give it to a device of theirs.
      await expect((await as(boss)).meters.update({ id: device.id, model })).rejects.toThrow(refused);
    });

    it("a gateway that names a model gets the organisation's own profile before the shared one", async () => {
      await addProfile(db, `BESS@${a.org}`, { orgId: a.org, deviceType: "bess", brand: "Ours" });
      await addProfile(db, `ONLY-B@${b.org}`, { orgId: b.org });
      fleetChanged();
      const seen = async (s: Side, address: number, guess: string) => {
        const m = (await provision.deviceFor(s.gateway, address, guess))!;
        return [m.model, m.brand, m.deviceType, m.name];
      };
      expect(await seen(a, 1, "BESS")).toEqual([`BESS@${a.org}`, "Ours", "bess", "BESS #1"]);
      expect(await seen(b, 1, "BESS")).toEqual(["BESS", "Maker", "bess", "BESS #1"]);
      expect((await seen(a, 2, "ONLY-B"))[0]).toBe("PEM3000");
      expect((await seen(a, 3, `ONLY-B@${b.org}`))[0]).toBe("PEM3000");
      expect((await seen(b, 2, "ONLY-B"))[0]).toBe(`ONLY-B@${b.org}`);
    });
  });

  it("a device is what its profile says, unless somebody says otherwise", async () => {
    const own = await as(a.engineer);
    const place = { gatewayId: a.gateway.id, name: "New" };
    const battery = await own.meters.create({ ...place, model: "BESS", modbusAddress: 1 });
    expect(battery).toMatchObject({ deviceType: "bess", brand: "Maker" });
    expect(await own.meters.create({ ...place, model: "BESS", modbusAddress: 2, deviceType: "meter" })).toMatchObject({ deviceType: "meter" });
    expect(await own.meters.update({ id: battery.id, model: "PEM3000" })).toMatchObject({ model: "PEM3000", deviceType: "meter", brand: null });
    expect(await own.meters.update({ id: battery.id, model: "BESS", deviceType: "inverter", brand: "Us" })).toMatchObject({ deviceType: "inverter", brand: "Us" });
  });

  describe("with a battery that is running", () => {
    let battery: SimDevice;
    let server: SimServer;
    let bess: Meter;
    const setpoint = () => battery.registers.get(50);
    const run = (meter: Meter, kw: number) => execute.executeAndLog(meter, POWER, kw, null);

    beforeEach(async () => {
      battery = new SimDevice();
      battery.registers.set(50, 0);
      server = await serveTcp({ 1: battery, 2: battery });
      bess = await addMeter(db, a.gateway, "BESS", { host: "127.0.0.1", port: server.port, unitId: 1, deviceType: "bess" });
      await run(bess, 40);
      expect(setpoint()).toBe(40);
    });
    afterEach(() => server.close());

    it("a copy is the same in everything, and devices change over to it without a stop", async () => {
      const own = await as(a.engineer);
      const source = await byModel("BESS");
      const second = await addMeter(db, a.gateway, "BESS");
      const copy = await own.profiles.copy({ id: source.id, name: "BESS", deviceIds: [bess.id] });
      const { id: _i, model: _m, orgId: _o, createdAt: _c, updatedAt: _u, ...same } = source;
      expect(await byModel(copy.model)).toMatchObject({ ...same, id: copy.id, orgId: a.org, model: `BESS@${a.org}` });
      expect(setpoint()).toBe(40);
      bess = await loadMeter(db, bess.id);
      expect([bess.model, bess.controlLockedAt]).toEqual([copy.model, null]);
      expect((await loadMeter(db, second.id)).model).toBe("BESS"); // not chosen
      expect((await run(bess, 30)).status).toBe("ok");

      await expect(own.profiles.copy({ id: source.id, name: "BESS" })).rejects.toMatchObject({ code: "CONFLICT" });
      const foreign = await addMeter(db, b.gateway, "BESS");
      await expect(own.profiles.copy({ id: source.id, name: "Two", deviceIds: [foreign.id] })).rejects.toMatchObject({ code: "FORBIDDEN" });
      await expect(own.profiles.copy({ id: source.id, name: "Two", deviceIds: [second.id, bess.id] })).rejects.toThrow("does not have the profile");
      expect(await byModel(`Two@${a.org}`)).toBeUndefined();
      expect((await loadMeter(db, second.id)).model).toBe("BESS");

      // The platform takes a good one over into the library.
      const adopted = await (await as(boss)).profiles.copy({ id: copy.id, name: "BESS-2", deviceIds: [bess.id] });
      expect(await byModel("BESS-2")).toMatchObject({ id: adopted.id, orgId: null, verificationStatus: "bench_verified" });
      expect(setpoint()).toBe(30);
    });

    it("it is brought to rest before its profile stops allowing commands", async () => {
      const own = await as(a.engineer);
      const { id } = await own.profiles.copy({ id: (await byModel("BESS")).id, name: "Ours", deviceIds: [bess.id] });
      // Something that has nothing to do with it.
      await own.profiles.updateVerification({ id, verifiedNotes: "Serial 2" });
      await own.profiles.updateVerification({ id, allowUnverifiedControl: true });
      expect(setpoint()).toBe(40);
      expect(await own.profiles.updateVerification({ id, verificationStatus: "draft" })).toMatchObject({ verificationStatus: "draft" });
      expect(setpoint()).toBe(40); // the override still allows commands
      expect(await own.profiles.updateVerification({ id, allowUnverifiedControl: false })).toMatchObject({ allowUnverifiedControl: false });
      expect(setpoint()).toBe(0);
      expect((await loadMeter(db, bess.id)).controlLockedAt).toBeNull();
      await expect(run(await loadMeter(db, bess.id), 10)).rejects.toThrow('Profile "Ours" is unverified');
    });

    it("one that does not confirm is not let go by accident", async () => {
      const platform = await as(boss);
      const { id } = await byModel("BESS");
      battery.silent = true;
      battery.onWrite = () => undefined;
      await expect(platform.profiles.updateVerification({ id, verificationStatus: "draft" })).rejects.toMatchObject({
        code: "PRECONDITION_FAILED",
        message: expect.stringContaining(`Not confirmed at rest: ${bess.name}`),
      });
      expect((await byModel("BESS")).verificationStatus).toBe("bench_verified");
      expect((await loadMeter(db, bess.id)).controlLockedAt).toBeNull();
      await platform.profiles.updateVerification({ id, verificationStatus: "draft", force: true });
      expect((await byModel("BESS")).verificationStatus).toBe("draft");
    });

    it("a reading that control decides by, read in another way, has to be verified again", async () => {
      const platform = await as(boss);
      const { id } = await byModel("BESS");
      const withChange = (key: string, over: Partial<RegisterDef>) => REGISTERS.map((d) => (d.key === key ? { ...d, ...over } : d));
      const kept = { verificationStatus: "bench_verified", dischargePositive: false, verifiedBy: boss.id };
      expect(await platform.profiles.updateMap({ id, registerMap: withChange("dcVoltage", { address: 99 }) })).toMatchObject(kept);
      expect(await platform.profiles.updateMap({ id, registerMap: withChange("socPercent", { label: "Charge", max: 100 }) })).toMatchObject(kept);
      expect(setpoint()).toBe(40);
      expect(await platform.profiles.updateMap({ id, registerMap: withChange("socPercent", { scale: 1 }) })).toMatchObject({
        verificationStatus: "draft",
        verifiedBy: null,
        verifiedAt: null,
        dischargePositive: false,
      });
      expect(setpoint()).toBe(0);
      // Its sign was found out with the register it had.
      expect(await platform.profiles.updateMap({ id, registerMap: REGISTERS.slice(0, 1) })).toMatchObject({ dischargePositive: null });
      await expect(platform.profiles.updateVerification({ id, verificationStatus: "field_verified" })).rejects.toThrow("Sign convention not recorded");
    });

    it("it is brought to rest at the old address before it gets another one", async () => {
      const own = await as(a.engineer);
      await own.meters.update({ id: bess.id, name: "Big battery", pollIntervalSec: 5, port: server.port, unitId: 1, model: "BESS" });
      expect(setpoint()).toBe(40);
      const moved = await own.meters.update({ id: bess.id, unitId: 2 });
      expect([moved.unitId, moved.name, moved.controlLockedAt, setpoint()]).toEqual([2, "Big battery", null, 0]);

      await run(moved, 20);
      await server.close();
      await expect(own.meters.update({ id: bess.id, port: 1 })).rejects.toMatchObject({ code: "PRECONDITION_FAILED" });
      expect((await loadMeter(db, bess.id)).port).toBe(server.port);
      expect((await own.meters.update({ id: bess.id, port: 1, force: true })).port).toBe(1);
    });

    it("the same before it gets another profile, and what the energy management wanted of it is not lost", async () => {
      const own = await as(a.engineer);
      await db.insert(emsDeviceState).values({ meterId: bess.id, channel: "power", target: 40, applied: 40, source: "schedule", status: "ok" });
      const state = async () => (await db.select().from(emsDeviceState).where(and(eq(emsDeviceState.meterId, bess.id), eq(emsDeviceState.channel, "power"))))[0];
      battery.silent = true;
      battery.onWrite = () => undefined;
      await expect(own.meters.update({ id: bess.id, model: "PEM3000" })).rejects.toMatchObject({ code: "PRECONDITION_FAILED" });
      expect(await state()).toMatchObject({ status: "failed", applied: null }); // tried again at once
      battery.silent = false;
      battery.onWrite = (address, value) => void battery.registers.set(address, value);
      await own.meters.update({ id: bess.id, unitId: 2 });
      expect(await state()).toMatchObject({ status: "manual", target: 40 });
      await own.meters.update({ id: bess.id, model: "PEM3000" });
      expect(await state()).toBeUndefined(); // a meter cannot be told anything
      expect(setpoint()).toBe(0);
    });

    it("an emergency stop outlasts the change, and one that was not confirmed is asked about", async () => {
      const own = await as(a.engineer);
      await own.control.setLock({ meterId: bess.id, locked: true, reason: "smoke" });
      expect(setpoint()).toBe(0);
      expect(await own.meters.update({ id: bess.id, unitId: 2 })).toMatchObject({ unitId: 2, controlLockReason: "smoke" });
      await server.close();
      await own.control.setLock({ meterId: bess.id, locked: true, reason: "smoke" });
      await expect(own.meters.update({ id: bess.id, unitId: 1 })).rejects.toThrow("its emergency stop was not confirmed");
      expect(await own.meters.update({ id: bess.id, unitId: 1, force: true })).toMatchObject({ unitId: 1, controlLockReason: "smoke" });
    });

    it("the connection test asks the device itself", async () => {
      battery.registers.set(10, 550);
      battery.registers.set(11, 120); // 12 kW, counted the other way round
      const own = await as(a.engineer);
      const at = { model: "BESS", host: "127.0.0.1", port: server.port };
      expect(await own.meters.testConnection({ ...at, unitId: 2 })).toMatchObject({ ok: true, asked: "device", values: { socPercent: 55, batteryPowerKw: -12 } });
      expect(await own.meters.testConnection({ ...at, unitId: 3 })).toMatchObject({ ok: false, asked: "device", error: "Timed out" });
      // A G30 reads its devices itself.
      expect(await own.meters.testConnection({ model: "BESS", gatewayId: a.gateway.id })).toEqual({ asked: "gateway", ok: false, ms: 0 });
    });
  });
});
