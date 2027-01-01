// Deleting a device, a gateway, a site or an organisation, and the export that
// comes before it: what stands in the way, and whether anything stays behind.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { eq, inArray } from "drizzle-orm";
import {
  alarmRules, alarmSuppressions, auditLog, commands, dataExports, deviceRegistrations, emsPeakShaving, emsSchedules, gateways, gridLimits,
  maintenanceWindows, meters, notificationChannels, orgs, sites, tariffPeriods, tariffPrices, tariffs, telemetry, users,
  webhookSubscriptions,
} from "@db/schema";
import type { Gateway, Meter, User } from "@db/schema";
import { createTestDatabase, MYSQL_TEST_URL } from "./helpers/database";
import { fillEveryTable, referencesTo, type Refs } from "./helpers/everything";
import { addGateway, addMeter, addProfile, addSite, loadMeter } from "./helpers/plant";
import { serveTcp, SimDevice, type SimServer } from "./helpers/sim-device";
import { addApiKey, addOrg, addUser, as } from "./helpers/tenants";

process.env.MODBUS_TIMEOUT_MS = "300";
process.env.TZ = "Europe/Skopje"; // a server that does not run in UTC

describe.skipIf(!MYSQL_TEST_URL)("deleting", () => {
  let drop: () => Promise<void>;
  let db: ReturnType<typeof import("../api/queries/connection").getDb>;
  let execute: typeof import("../api/control/execute");
  let server: SimServer;
  let battery: SimDevice;

  /** One tenant with a site, a gateway and a battery on it. */
  type Side = { org: number; site: number; gateway: Gateway; bess: Meter; grid: Meter; engineer: User };
  const side = async (): Promise<Side> => {
    const org = await addOrg(db);
    const site = await addSite(db, "Europe/Skopje", org);
    const gateway = await addGateway(db, "json", site, org);
    return {
      org,
      site,
      gateway,
      bess: await addMeter(db, gateway, "SIM-BESS", { host: "127.0.0.1", port: server.port, unitId: 1 }),
      grid: await addMeter(db, gateway, "SIM-METER"),
      engineer: await addUser(db, org, "engineer"),
    };
  };
  const refsOf = (s: Side, meter = s.bess): Refs => ({ meter: meter.id, gateway: s.gateway.id, site: s.site, org: s.org });
  // The rows these tests make themselves, and org-wide things a device has no part in.
  const OWN = ["meters", "gateways", "sites", "org_memberships", "users"];
  /** Prices hang on a tariff, not on the organisation. */
  const addPrices = async (s: Side): Promise<number> => {
    const [{ id: tariffId }] = await db.select().from(tariffs).where(eq(tariffs.orgId, s.org));
    await db.insert(tariffPeriods).values({ tariffId, importPrice: 0.1 });
    await db.insert(tariffPrices).values({ tariffId, hourStart: new Date(), importPrice: 0.1 });
    return tariffId;
  };
  const pricesOf = async (tariffId: number): Promise<number> =>
    (await db.select().from(tariffPeriods).where(eq(tariffPeriods.tariffId, tariffId))).length +
    (await db.select().from(tariffPrices).where(eq(tariffPrices.tariffId, tariffId))).length;
  const peak = (s: Side) => ({ sourceMeterId: s.grid.id, bessMeterId: s.bess.id, thresholdKw: 100, maxDischargeKw: 40, orgId: s.org });

  beforeAll(async () => {
    process.env.TELEMETRY_WAL_DIR = "off";
    process.env.EXPORT_OUT_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "exports-"));
    ({ drop } = await createTestDatabase("removal"));
    db = (await import("../api/queries/connection")).getDb();
    execute = await import("../api/control/execute");
    await addProfile(db, "SIM-BESS", { controllable: { chargeDischargePowerKw: { address: 50, min: -60, max: 60, unit: "kW" } } });
    await addProfile(db, "SIM-METER");
  }, 60_000);
  afterAll(async () => {
    fs.rmSync(process.env.EXPORT_OUT_DIR!, { recursive: true, force: true });
    await drop?.();
  });
  beforeEach(async () => {
    battery = new SimDevice();
    server = await serveTcp({ 1: battery });
  });
  afterEach(() => server.close());

  it("a device goes with everything about it; only the record of its commands stays", async () => {
    const s = await side();
    const filled = await fillEveryTable(db, refsOf(s), OWN);
    expect(filled.length).toBeGreaterThan(30);
    await fillEveryTable(db, refsOf(s, s.grid), [...OWN, "device_registrations", "commissioning_signoffs", "grid_limits"]);
    const other = await referencesTo(db, { meter: s.grid.id });
    await db.delete(alarmSuppressions);
    const [rule] = await db.select().from(alarmRules).where(eq(alarmRules.meterId, s.bess.id));
    const silence = { startsAt: new Date(), endsAt: new Date(), reason: "x" };
    await db.insert(alarmSuppressions).values([
      { ...silence, scope: "meter", refId: s.bess.id },
      { ...silence, scope: "rule", refId: rule.id },
      { ...silence, scope: "meter", refId: s.grid.id },
    ]);

    // What other rows say about it: the site's meter at the grid, and its parts.
    await db.update(sites).set({ gridMeterId: s.bess.id }).where(eq(sites.id, s.site));
    await db.update(meters).set({ partOfId: s.bess.id }).where(eq(meters.id, s.grid.id));

    await (await as(s.engineer)).meters.remove({ id: s.bess.id });
    expect(await referencesTo(db, { meter: s.bess.id })).toEqual({ "commands.meter_id": 1 });
    expect(await referencesTo(db, { meter: s.grid.id })).toEqual(other);
    expect((await db.select().from(alarmSuppressions)).map((r) => [r.scope, r.refId])).toEqual([["meter", s.grid.id]]);
    await vi.waitFor(async () => {
      const [entry] = await db.select().from(auditLog).where(eq(auditLog.procedure, "meters.remove"));
      expect(entry.summary).toContain(`${s.bess.name} (SIM-BESS)`);
    });
  });

  it("a gateway goes with its devices, its own alarms and its jobs, and is expected again if it was registered", async () => {
    const s = await side();
    const elsewhere = await addGateway(db, "json", s.site, s.org);
    await db.insert(deviceRegistrations).values({ uid: s.gateway.uid, orgId: s.org, gatewayId: s.gateway.id, claimedAt: new Date() });
    // Rows that belong to the gateway alone, like the alarm that it is silent.
    await fillEveryTable(db, { ...refsOf(s), meter: 999_999 }, [...OWN, "device_registrations"]);
    const op = await as(s.engineer);
    expect(await op.gateways.remove({ id: s.gateway.id })).toEqual({ ok: true, removedMeters: 2 });
    expect(await referencesTo(db, { gateway: s.gateway.id })).toEqual({ "commands.gateway_id": 1 });
    expect(await referencesTo(db, { meter: s.bess.id })).toEqual({});
    const [reg] = await db.select().from(deviceRegistrations).where(eq(deviceRegistrations.uid, s.gateway.uid));
    expect(reg).toMatchObject({ gatewayId: null, claimedAt: null });
    expect(await db.select().from(gateways).where(eq(gateways.siteId, s.site))).toMatchObject([{ id: elsewhere.id }]);
  });

  it("what other devices depend on is refused, with the reason", async () => {
    const s = await side();
    const op = await as(s.engineer);
    await db.insert(emsPeakShaving).values(peak(s));
    await db.insert(gridLimits).values({ siteId: s.site, pccMeterId: s.grid.id, maxExportKw: 10, orgId: s.org });
    await expect(op.meters.remove({ id: s.grid.id })).rejects.toThrow(
      `the connection limit of "Plant" is measured by "${s.grid.name}"; peak shaving with "${s.bess.name}" follows "${s.grid.name}"`,
    );
    await expect(op.gateways.remove({ id: s.gateway.id, force: true })).rejects.toThrow("connection limit");
    await db.update(gridLimits).set({ enabled: false }).where(eq(gridLimits.siteId, s.site));
    await expect(op.meters.remove({ id: s.grid.id })).rejects.toThrow("peak shaving");
    // Not when the battery goes too.
    await op.gateways.remove({ id: s.gateway.id });
    expect(await db.select().from(emsPeakShaving).where(eq(emsPeakShaving.orgId, s.org))).toEqual([]);
    expect(await db.select().from(gridLimits).where(eq(gridLimits.orgId, s.org))).toEqual([]);
  });

  it("a running battery is stopped first, and one that does not confirm is not deleted by accident", async () => {
    const s = await side();
    const op = await as(s.engineer);
    await execute.executeAndLog(s.bess, "chargeDischargePowerKw", 40, s.engineer.id);
    expect(battery.registers.get(50)).toBe(40);
    await server.close();
    await expect(op.meters.remove({ id: s.bess.id })).rejects.toMatchObject({ code: "PRECONDITION_FAILED" });
    expect((await loadMeter(db, s.bess.id)).controlLockedAt).toBeNull(); // as it was
    server = await serveTcp({ 1: battery });
    await db.update(meters).set({ port: server.port }).where(eq(meters.id, s.bess.id));
    await op.meters.remove({ id: s.bess.id });
    expect(battery.registers.get(50)).toBe(0);
    expect((await db.select().from(commands).where(eq(commands.meterId, s.bess.id))).map((c) => [c.controlValue, c.status])).toEqual([
      [40, "ok"],
      [0, "failed"],
      [0, "ok"],
    ]);

    // Gone from the wall as well: then a person says so.
    const t = await side();
    const run = await as(t.engineer);
    await execute.executeAndLog(t.bess, "chargeDischargePowerKw", -20, null);
    await db.update(meters).set({ port: 1 }).where(eq(meters.id, t.bess.id));
    await expect(run.gateways.remove({ id: t.gateway.id })).rejects.toThrow("could no longer be stopped");
    await run.gateways.remove({ id: t.gateway.id, force: true });
    expect(await loadMeter(db, t.bess.id)).toBeUndefined();
  }, 20_000);

  it("a battery nobody commanded is left alone, and an emergency stop is not lifted by deleting", async () => {
    const s = await side();
    const op = await as(s.engineer);
    battery.registers.set(50, 33); // somebody else's setpoint
    await op.control.setLock({ meterId: s.bess.id, locked: true, reason: "smoke" });
    expect(battery.registers.get(50)).toBe(0);
    await expect(op.meters.remove({ id: s.bess.id, force: true })).rejects.toThrow("emergency stop");
    await op.control.setLock({ meterId: s.bess.id, locked: false });
    battery.registers.set(50, 33);
    await op.meters.remove({ id: s.bess.id });
    expect(battery.registers.get(50)).toBe(33);
  });

  it("an emergency stop pressed during a deletion stays", async () => {
    const s = await side();
    const op = await as(s.engineer);
    await execute.executeAndLog(s.bess, "chargeDischargePowerKw", 15, null);
    battery.silent = true;
    battery.onWrite = () => undefined;
    const removal = op.meters.remove({ id: s.bess.id });
    await vi.waitFor(async () => expect((await loadMeter(db, s.bess.id)).controlLockReason).toBe(execute.LETTING_GO), { interval: 10 });
    await db.update(meters).set({ controlLockReason: "smoke" }).where(eq(meters.id, s.bess.id));
    await expect(removal).rejects.toThrow("Not confirmed at rest");
    expect((await loadMeter(db, s.bess.id)).controlLockReason).toBe("smoke");
  });

  it("only by its own organisation", async () => {
    const [s, t] = [await side(), await side()];
    const op = await as(s.engineer);
    await expect(op.meters.remove({ id: t.bess.id })).rejects.toThrow("another organization");
    await expect(op.gateways.remove({ id: t.gateway.id })).rejects.toThrow("another organization");
    await expect(op.sites.remove({ id: t.site })).rejects.toThrow("another organization");
    await expect(op.meters.remove({ id: 999_999 })).rejects.toThrow("not found");
    // A device of theirs that sits behind our gateway.
    const guest = await addMeter(db, s.gateway, "SIM-METER", { orgId: t.org });
    await expect(op.gateways.remove({ id: s.gateway.id })).rejects.toThrow("another organization");
    expect(await loadMeter(db, guest.id)).toBeDefined();
  });

  it("a site leaves its hardware behind, but nothing that would now mean every site", async () => {
    const s = await side();
    const op = await as(s.engineer);
    await fillEveryTable(db, { ...refsOf(s), meter: s.grid.id }, OWN);
    const [plan] = await db.insert(emsSchedules).values({
      meterId: s.bess.id, name: "evening", dayOfWeekMask: 127, startMin: 1080, endMin: 1320, mode: "discharge", orgId: s.org,
    }).$returningId();
    await db.update(gridLimits).set({ enabled: true }).where(eq(gridLimits.siteId, s.site));
    await db.update(tariffs).set({ enabled: true, name: "Day/night" }).where(eq(tariffs.siteId, s.site));
    await expect(op.sites.remove({ id: s.site })).rejects.toThrow(
      `its connection limit is active; the tariff "Day/night" is for this site; the schedules of "${s.bess.name}" run by its clock`,
    );
    await db.update(gridLimits).set({ enabled: false }).where(eq(gridLimits.siteId, s.site));
    await db.update(tariffs).set({ enabled: false }).where(eq(tariffs.siteId, s.site));
    await db.delete(emsSchedules).where(eq(emsSchedules.id, plan.id));
    const tariff = await addPrices(s);
    expect(await op.sites.remove({ id: s.site })).toEqual({ ok: true, unboundGateways: 1, unboundMeters: 2 });
    expect(await referencesTo(db, { site: s.site })).toEqual({});
    expect(await pricesOf(tariff)).toBe(0);
    expect((await db.select().from(maintenanceWindows)).filter((w) => w.siteId === null)).toEqual([]);
    expect(await loadMeter(db, s.bess.id)).toMatchObject({ siteId: null, orgId: s.org });
  });

  it("an organisation leaves nothing but the platform's audit log, and touches nobody else", async () => {
    const { purgeOrg } = await import("../api/orgs/purge");
    const [s, t] = [await side(), await side()];
    for (const x of [s, t]) await fillEveryTable(db, refsOf(x), OWN);
    const [mine, others] = [await addPrices(s), await addPrices(t)];
    const theirs = await referencesTo(db, refsOf(t));
    battery.registers.set(50, 7);
    await execute.executeAndLog(s.bess, "chargeDischargePowerKw", 25, null);
    const counts = await purgeOrg(s.org);
    expect(battery.registers.get(50)).toBe(0);
    expect(await referencesTo(db, refsOf(s))).toEqual({ "audit_log.org_id": expect.any(Number) });
    expect(await referencesTo(db, refsOf(t))).toEqual(theirs);
    expect([await pricesOf(mine), await pricesOf(others)]).toEqual([0, 2]);
    expect(counts).toMatchObject({ telemetry: 1, alarms: 1, commands: 3, meters: 2, gateways: 1, sites: 1, users: 1, emsDeviceState: 1, orgs: 1 });
    expect(await db.select().from(orgs).where(inArray(orgs.id, [s.org, t.org]))).toMatchObject([{ id: t.org }]);
  });

  it("raw measurements are read a page at a time, none twice and none left out", async () => {
    const { MySqlTelemetryStore } = await import("../api/telemetry/mysql-store");
    const s = await side();
    const t0 = Date.parse("2026-11-30T22:30:00Z");
    // Two samples in every second, so that a page can end between them.
    const rows = Array.from({ length: 25 }, (_, i) => ({
      meterId: i % 2 ? s.bess.id : s.grid.id, ts: new Date(t0 + Math.floor(i / 2) * 1000), activePowerKw: i, valuesJson: { i },
    }));
    await db.insert(telemetry).values(rows);
    const pages: Array<Array<Record<string, unknown>>> = [];
    for await (const page of new MySqlTelemetryStore().exportRaw([s.bess.id, s.grid.id], new Date(t0), new Date(t0 + 11_000), 4)) pages.push(page);
    expect(pages.map((p) => p.length)).toEqual([4, 4, 4, 4, 4, 4]);
    expect(pages.flat().map((r) => r.activePowerKw)).toEqual(rows.slice(0, 24).map((r) => r.activePowerKw));
    expect(pages[0][0]).toMatchObject({ meterId: s.grid.id, ts: new Date(t0), valuesJson: { i: 0 } });
  });

  it("an export holds everything the organisation has, without its secrets, and says that it is complete", async () => {
    const { exportSweep } = await import("../api/orgs/export");
    const [s, t] = [await side(), await side()];
    for (const x of [s, t]) await fillEveryTable(db, refsOf(x), [...OWN, "data_exports", "notification_channels", "webhook_subscriptions", "api_keys"]);
    await addPrices(s);
    const key = await addApiKey(db, s.org, ["read"]);
    await db.insert(notificationChannels).values({ name: "tg", type: "telegram", target: "SECRET-1:chat", orgId: s.org });
    await db.insert(webhookSubscriptions).values({ name: "erp", url: "https://erp.invalid/SECRET-2", secret: "SECRET-3", events: [], orgId: s.org });
    await db.update(users).set({ passwordHash: "SECRET-4", totpSecretEnc: "SECRET-5" }).where(eq(users.id, s.engineer.id));
    const admin = await as(await addUser(db, s.org, "admin"));
    const range = { rangeFrom: new Date(Date.now() - 3_600_000), rangeTo: new Date(Date.now() + 60_000) };
    const { id } = await admin.orgs.requestExport({ includeTelemetry: true, ...range });
    // One that a stopped server left behind would block the organisation for good.
    await db.update(dataExports).set({ status: "running" }).where(eq(dataExports.id, id));
    await expect(admin.orgs.requestExport({})).rejects.toThrow("already being built");
    await exportSweep();
    expect((await admin.orgs.exports())[0]).toMatchObject({ status: "failed", error: expect.stringContaining("stopped") });
    await admin.orgs.requestExport({ includeTelemetry: true, ...range });
    await exportSweep();
    const [done] = await admin.orgs.exports();
    expect(done).toMatchObject({ status: "ready", error: null });

    const [{ filePath }] = await db.select().from(dataExports).where(eq(dataExports.id, done.id));
    const text = fs.readFileSync(filePath!, "utf8");
    const lines = text.trim().split("\n").map((l) => JSON.parse(l) as Record<string, unknown>);
    expect(lines.at(-1)).toEqual({ _export: done.id, _complete: true, _rows: done.rowCounts });
    const counts = done.rowCounts as Record<string, number>;
    expect(Object.entries(counts).filter(([, n]) => n === 0)).toEqual([]);
    expect(counts).toMatchObject({ sites: 1, gateways: 1, devices: 2, users: 2, telemetry: 1, alarms: 1, commands: 1, tariffs: 1 });
    // Nothing of anybody else, and nothing that opens a door.
    const rows = lines.filter((l) => !Object.keys(l).some((k) => k.startsWith("_")));
    expect(rows.filter((r) => r.orgId === t.org || r.meterId === t.bess.id)).toEqual([]);
    // A profile of its own, also when no device uses it (yet).
    expect(rows.filter((r) => "registerMap" in r && r.orgId === s.org)).toHaveLength(1);
    expect(text).not.toContain("SECRET-");
    expect(text).not.toContain(key);
    const [{ keyHash }] = await db.select().from((await import("@db/schema")).apiKeys);
    expect(text).not.toContain(keyHash);
    expect(await db.select().from(sites).where(eq(sites.id, s.site))).toHaveLength(1);
  });
});
