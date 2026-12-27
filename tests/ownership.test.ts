// Whose a device, a gateway, a site, a report is: decided when it is made, and
// not mixed up afterwards by anybody.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import ExcelJS from "exceljs";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { eq } from "drizzle-orm";
import { deviceRegistrations, gateways, meters, reportSchedules, sites } from "@db/schema";
import type { Meter, User } from "@db/schema";
import { createTestDatabase, MYSQL_TEST_URL } from "./helpers/database";
import { addGateway, addMeter, addProfile, addSite, loadMeter } from "./helpers/plant";
import { addOrg, addUser, as } from "./helpers/tenants";

const NET = { name: "Inverter", model: "inv", host: "10.0.0.5", port: 502, unitId: 1 };

describe.skipIf(!MYSQL_TEST_URL)("ownership", () => {
  let db: ReturnType<(typeof import("../api/queries/connection"))["getDb"]>;
  let drop: () => Promise<void>;
  let boss: User;

  interface Side {
    org: number;
    site: number;
    engineer: User;
    admin: User;
  }
  let a: Side;
  let b: Side;
  const side = async (): Promise<Side> => {
    const org = await addOrg(db);
    return { org, site: await addSite(db, "UTC", org), engineer: await addUser(db, org, "engineer"), admin: await addUser(db, org, "admin") };
  };

  beforeAll(async () => {
    ({ drop } = await createTestDatabase("owner"));
    db = (await import("../api/queries/connection")).getDb();
    await addProfile(db, "inv");
    await addProfile(db, "PEM3000");
    boss = await addUser(db, await addOrg(db), "admin", { isSuperadmin: true });
  }, 60_000);
  afterAll(() => drop());
  beforeEach(async () => {
    for (const table of [meters, gateways, deviceRegistrations, reportSchedules]) await db.delete(table);
    [a, b] = [await side(), await side()];
  });

  const rowOf = async (gatewayId: number) => (await db.select().from(gateways).where(eq(gateways.id, gatewayId)))[0];

  describe("a device reached over the network", () => {
    it("is added by the engineers of an organisation, to a row of its own", async () => {
      const own = await as(a.engineer);
      const other = await as(b.engineer);
      // All at the same moment, the first ones of this organisation.
      const added = await Promise.all([1, 2, 3, 4, 5].map((unitId) => own.meters.create({ ...NET, unitId })));
      const [first] = added;
      const theirs = await other.meters.create({ ...NET, host: "10.0.0.6" });
      expect(first).toMatchObject({ orgId: a.org, host: "10.0.0.5", unitId: 1 });
      expect(new Set(added.map((m) => m.gatewayId))).toEqual(new Set([first.gatewayId]));
      expect(new Set(added.map((m) => m.modbusAddress)).size).toBe(5);
      expect(await rowOf(first.gatewayId)).toMatchObject({ uid: `direct-tcp-${a.org}`, orgId: a.org, transport: "tcp" });
      expect(await rowOf(theirs.gatewayId)).toMatchObject({ uid: `direct-tcp-${b.org}`, orgId: b.org });
      expect((await own.gateways.list()).map((g) => [g.id, g.meterCount])).toEqual([[first.gatewayId, 5]]);
      expect((await other.meters.list()).map((m) => m.id)).toEqual([theirs.id]);
    });

    it("is in the platform once, whoever registers it", async () => {
      const [own, other, su] = [await as(a.engineer), await as(b.engineer), await as(boss)];
      await own.meters.create(NET);
      await expect(other.meters.create(NET)).rejects.toMatchObject({ code: "CONFLICT" });
      // The other units there are in the same plant.
      await expect(other.meters.create({ ...NET, unitId: 9 })).rejects.toThrow("A device of another organization is at this address");
      await expect(other.meters.testConnection({ model: "inv", host: NET.host, unitId: 9 })).rejects.toThrow("another organization");
      const second = await own.meters.create({ ...NET, unitId: 9 });
      await expect(own.meters.update({ id: second.id, unitId: 1 })).rejects.toThrow("already exists");
      // Its own address is not somebody else's.
      expect(await own.meters.update({ id: second.id, unitId: 9, port: 502, name: "PV 2" })).toMatchObject({ name: "PV 2", unitId: 9 });
      const elsewhere = await other.meters.create({ ...NET, host: "10.0.0.6" });
      await expect(other.meters.update({ id: elsewhere.id, host: NET.host, unitId: 8 })).rejects.toThrow("another organization");
      // A plant with meters of several customers is shared out by the platform.
      expect(await su.meters.create({ ...NET, unitId: 8, siteId: b.site })).toMatchObject({ orgId: b.org });
      await expect(su.meters.create({ ...NET, siteId: b.site })).rejects.toThrow("already exists");
    });

    it("is there once also when two add it at the same moment", async () => {
      const callers = [await as(a.engineer), await as(b.engineer), await as(a.engineer)];
      for (let round = 0; round < 5; round++) {
        await db.delete(meters);
        const results = await Promise.allSettled(callers.map((c) => c.meters.create(NET)));
        const left = await db.select({ id: meters.id }).from(meters);
        expect(left.length).toBeLessThanOrEqual(1);
        expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(left.length);
      }
    });

    it("belongs to the organisation of its site, also when a platform administrator adds it", async () => {
      const su = await as(boss);
      expect(await su.meters.create({ ...NET, siteId: b.site })).toMatchObject({ orgId: b.org, siteId: b.site });
      await expect((await as(a.engineer)).meters.create({ ...NET, unitId: 3, siteId: b.site })).rejects.toMatchObject({ code: "FORBIDDEN" });
      // One who belongs nowhere has to say whose it is.
      const nowhere = await as(await addUser(db, null, "admin", { isSuperadmin: true }));
      await expect(nowhere.meters.create({ ...NET, unitId: 4 })).rejects.toThrow("Choose an organization first");
      await expect(nowhere.sites.create({ name: "Nobody's" })).rejects.toThrow("Choose an organization first");
      const site = await nowhere.sites.create({ name: "Theirs", orgId: a.org });
      expect((await db.select().from(sites).where(eq(sites.id, site.id)))[0].orgId).toBe(a.org);
    });
  });

  describe("a device behind a gateway", () => {
    it("belongs to the organisation of the gateway", async () => {
      const gw = await addGateway(db, "json", undefined, b.org);
      const su = await as(boss);
      const device = await su.meters.create({ name: "Main", model: "PEM3000", gatewayId: gw.id, modbusAddress: 7, siteId: b.site });
      expect(device).toMatchObject({ orgId: b.org, gatewayId: gw.id, modbusAddress: 7 });
      await expect(su.meters.create({ name: "Main", model: "PEM3000", gatewayId: gw.id, modbusAddress: 8, siteId: a.site })).rejects.toThrow(/Site belongs to another/);
      await expect(su.meters.update({ id: device.id, siteId: a.site })).rejects.toThrow(/Site belongs to another/);
      const other = await as(a.engineer);
      await expect(other.meters.create({ name: "x", model: "PEM3000", gatewayId: gw.id, modbusAddress: 9 })).rejects.toMatchObject({ code: "FORBIDDEN" });
      await expect(other.meters.testConnection({ model: "PEM3000", gatewayId: gw.id })).rejects.toMatchObject({ code: "FORBIDDEN" });
      await expect(other.meters.update({ id: device.id, siteId: a.site })).rejects.toMatchObject({ code: "FORBIDDEN" });
    });

    it("has a gateway, and an address of its own there", async () => {
      const own = await as(a.engineer);
      const gw = await addGateway(db, "transparent", a.site, a.org);
      const at = (modbusAddress: number) => ({ name: `m${modbusAddress}`, model: "PEM3000", gatewayId: gw.id, modbusAddress });
      await own.meters.create(at(1));
      const second = await own.meters.create(at(2));
      await expect(own.meters.create(at(1))).rejects.toMatchObject({ code: "CONFLICT", message: expect.stringMatching(/Modbus address/) });
      await expect(own.meters.update({ id: second.id, modbusAddress: 1 })).rejects.toMatchObject({ code: "CONFLICT" });
      // It is not made into one that is polled over the network.
      expect(await own.meters.update({ id: second.id, modbusAddress: 3, host: "10.0.0.9" })).toMatchObject({ modbusAddress: 3, host: null });
      const direct = await own.meters.create(NET);
      for (const nowhere of [{}, { gatewayId: direct.gatewayId }]) {
        await expect(own.meters.create({ name: "x", model: "PEM3000", modbusAddress: 5, ...nowhere })).rejects.toThrow(/Choose a gateway/);
      }
      await expect(own.meters.create({ ...at(6), model: "no-such" })).rejects.toThrow('There is no device profile "no-such"');
    });
  });

  it("a device is shown with its place, to its own organisation only", async () => {
    const gateway = await addGateway(db, "json", a.site, a.org);
    const meter = await addMeter(db, gateway, "PEM3000", { orgId: a.org });
    const site = (await db.select().from(sites).where(eq(sites.id, a.site)))[0];
    expect(await (await as(a.engineer)).meters.get({ id: meter.id })).toMatchObject({
      id: meter.id,
      gatewayName: gateway.name,
      transport: "json",
      siteName: site.name,
    });
    await expect((await as(b.engineer)).meters.get({ id: meter.id })).rejects.toMatchObject({ code: "NOT_FOUND" });
    await expect((await as(a.engineer)).meters.get({ id: 999_999 })).rejects.toMatchObject({ code: "NOT_FOUND" });
    const using = async (user: User) => (await (await as(user)).profiles.list()).find((p) => p.model === "PEM3000")!.devices;
    expect([await using(a.engineer), await using(b.engineer), await using(boss)]).toEqual([1, 0, 1]);
  });

  it("a gateway publishes under a prefix that can be subscribed to", async () => {
    const own = await as(a.engineer);
    const gateway = await addGateway(db, "transparent", a.site, a.org);
    await expect(own.gateways.update({ id: gateway.id, topicPrefix: "plant/#" })).rejects.toThrow("Topic prefix may only contain");
    expect(await own.gateways.update({ id: gateway.id, topicPrefix: "plant/north" })).toMatchObject({ topicPrefix: "plant/north" });
    // Left empty: the one it leaves the factory with.
    expect(await own.gateways.update({ id: gateway.id, topicPrefix: " ", name: "Hall" })).toMatchObject({ topicPrefix: "d2g", name: "Hall" });
  });

  it("a gateway goes to the site of its organisation, and nowhere else", async () => {
    const own = await as(a.engineer);
    const gw = await own.gateways.create({ uid: "GW-0001", name: "Hall", model: "C30", siteId: a.site });
    expect(gw).toMatchObject({ orgId: a.org, siteId: a.site });
    await expect(own.gateways.create({ uid: "GW-0002", name: "x", model: "C30", siteId: b.site })).rejects.toMatchObject({ code: "FORBIDDEN" });
    await expect(own.gateways.update({ id: gw.id, siteId: b.site })).rejects.toMatchObject({ code: "FORBIDDEN" });
    const su = await as(boss);
    await expect(su.gateways.update({ id: gw.id, siteId: b.site })).rejects.toThrow(/Site belongs to another/);
    expect(await su.gateways.create({ uid: "GW-0003", name: "x", model: "G30", siteId: b.site })).toMatchObject({ orgId: b.org });
    // Whoever had such a name would be handed the devices of an organisation.
    await expect(own.gateways.create({ uid: `direct-tcp-${b.org}`, name: "x", model: "G30" })).rejects.toThrow(/A UID has/);
    await expect((await as(a.admin)).orgs.registerDevice({ uid: `Direct-TCP-${b.org}` })).rejects.toThrow(/A UID has/);
  });

  describe("what arrived without an owner", () => {
    const orphan = async (over: Partial<Meter> = {}) => {
      const { atDirectPlace } = await import("../api/poller/direct-gateway");
      return atDirectPlace(null, async ({ gatewayId, modbusAddress }) =>
        addMeter(db, await rowOf(gatewayId), "inv", { modbusAddress, host: "10.0.0.7", port: 502, unitId: modbusAddress, orgId: null, siteId: null, ...over }),
      );
    };

    it("is given away device by device when it is polled directly", async () => {
      const [first, second] = [await orphan(), await orphan()];
      const su = await as(boss);
      const waiting = await su.orgs.unclaimedDevices();
      expect(waiting.gateways).toEqual([]); // the shared row is nobody's to have
      expect(waiting.devices.map((d) => d.id).sort()).toEqual([first.id, second.id]);
      await expect(su.orgs.claimGateway({ gatewayId: first.gatewayId, orgId: a.org })).rejects.toMatchObject({ code: "NOT_FOUND" });
      await su.orgs.claimDevice({ meterId: first.id, orgId: a.org });
      await su.orgs.claimDevice({ meterId: second.id, orgId: b.org });
      const [ours, theirs] = [await loadMeter(db, first.id), await loadMeter(db, second.id)];
      expect(await rowOf(ours.gatewayId)).toMatchObject({ uid: `direct-tcp-${a.org}`, orgId: a.org });
      expect(await rowOf(theirs.gatewayId)).toMatchObject({ uid: `direct-tcp-${b.org}`, orgId: b.org });
      expect([ours.unitId, theirs.unitId]).toEqual([first.unitId, second.unitId]);
      await expect(su.orgs.claimDevice({ meterId: first.id, orgId: b.org })).rejects.toMatchObject({ code: "CONFLICT" });
    });

    it("is stored under the new owner at once, not when a cache runs out", async () => {
      const { ensureMeter } = await import("../api/mqtt/handlers");
      const gw = await addGateway(db, "json", undefined, null as never);
      await db.update(gateways).set({ orgId: null }).where(eq(gateways.id, gw.id));
      const device = await addMeter(db, { ...gw, orgId: null }, "PEM3000", { modbusAddress: 3 });
      expect((await ensureMeter({ ...gw, orgId: null }, 3)).orgId).toBeNull();
      const own = await as(a.admin);
      // The papers come after the hardware.
      expect(await own.orgs.registerDevice({ uid: gw.uid, siteId: a.site })).toMatchObject({ claimedNow: true });
      expect(await rowOf(gw.id)).toMatchObject({ orgId: a.org, siteId: a.site });
      expect(await ensureMeter({ ...gw, orgId: a.org }, 3)).toMatchObject({ id: device.id, orgId: a.org });
      await expect((await as(b.admin)).orgs.registerDevice({ uid: gw.uid })).rejects.toThrow(/already belongs/);
      expect((await own.orgs.registrations()).map((r) => [r.uid, r.gatewayId])).toEqual([[gw.uid, gw.id]]);
    });

    it("is expected under one owner only", async () => {
      const own = await as(a.admin);
      await own.orgs.registerDevice({ uid: "GW-9001" });
      await expect((await as(b.admin)).orgs.registerDevice({ uid: "GW-9001" })).rejects.toThrow("GW-9001 is already registered");
      await expect(own.orgs.registerDevice({ uid: "GW-9002", siteId: b.site })).rejects.toMatchObject({ code: "FORBIDDEN" });
    });
  });

  describe("a scheduled report", () => {
    const plan = { name: "Weekly", frequency: "weekly" as const, format: "xlsx" as const, recipients: ["r@test.invalid"], hourLocal: 7 };

    it("is for a site of its organisation, and theirs alone to change and to run", async () => {
      const own = await as(a.engineer);
      await expect(own.reports.schedules.create({ ...plan, siteId: b.site })).rejects.toMatchObject({ code: "FORBIDDEN" });
      const { id } = await own.reports.schedules.create({ ...plan, siteId: a.site });
      await expect(own.reports.schedules.update({ id, patch: { siteId: b.site } })).rejects.toMatchObject({ code: "FORBIDDEN" });
      const other = await as(b.engineer);
      for (const attempt of [() => other.reports.schedules.runNow({ id }), () => other.reports.schedules.remove({ id })]) {
        await expect(attempt()).rejects.toMatchObject({ code: "FORBIDDEN" });
      }
      const su = await as(boss);
      await expect(su.reports.schedules.update({ id, patch: { siteId: b.site } })).rejects.toThrow(/Site belongs to another/);
      const { id: forB } = await su.reports.schedules.create({ ...plan, siteId: b.site });
      expect((await other.reports.schedules.list()).map((s) => s.id)).toEqual([forB]);
    });

    it("of all sites holds the devices of its organisation only", async () => {
      vi.stubEnv("REPORT_OUT_DIR", fs.mkdtempSync(path.join(os.tmpdir(), "reports-")));
      for (const s of [a, b]) await addMeter(db, await addGateway(db, "json", s.site, s.org), "PEM3000", { name: `Meter of ${s.org}` });
      const own = await as(a.engineer);
      const { id } = await own.reports.schedules.create(plan);
      const { path: file } = await own.reports.schedules.runNow({ id });
      const book = new ExcelJS.Workbook();
      await book.xlsx.readFile(file);
      const names = book.worksheets[0].getColumn(1).values.filter((v) => String(v).startsWith("Meter of"));
      expect(names).toEqual([`Meter of ${a.org}`]);
      fs.rmSync(process.env.REPORT_OUT_DIR!, { recursive: true });
      vi.unstubAllEnvs();
    });
  });
});
