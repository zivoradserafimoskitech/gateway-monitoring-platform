// Who may set up what in energy management, and what the screens and the REST
// API get to see of it: through the routers, on a real database, with two
// organisations.
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { and, eq } from "drizzle-orm";
import { emsDeviceState, emsPeakShaving, emsPlans, emsSchedules, gridLimits, tariffPrices, tariffs } from "@db/schema";
import type { Meter, User } from "@db/schema";
import { createTestDatabase, MYSQL_TEST_URL } from "./helpers/database";
import { addGateway, addMeter, addProfile, addSite } from "./helpers/plant";
import { addApiKey, addOrg, addUser, as } from "./helpers/tenants";
import { PLAN_EXAMPLE, PRICES_EXAMPLE } from "../api/rest/openapi";

describe.skipIf(!MYSQL_TEST_URL)("energy management of two organisations", () => {
  let drop: () => Promise<void>;
  let db: ReturnType<typeof import("../api/queries/connection").getDb>;
  type Side = { org: number; site: number; battery: Meter; grid: Meter; pv: Meter; engineer: User; viewer: User; key: string };
  let a: Side;
  let b: Side;
  let root: User;

  const side = async (): Promise<Side> => {
    const org = await addOrg(db);
    const site = await addSite(db, "UTC", org);
    const gateway = await addGateway(db, "tcp", site, org);
    const meter = (model: string, over = {}) => addMeter(db, gateway, model, over);
    return {
      org,
      site,
      battery: await meter("SIM-BESS", { deviceType: "bess" }),
      grid: await meter("SIM-METER"),
      pv: await meter("SIM-PV"),
      engineer: await addUser(db, org, "engineer"),
      viewer: await addUser(db, org, "viewer"),
      key: await addApiKey(db, org, ["read", "control", "ems:write"]),
    };
  };
  const rest = async (key: string, method: string, path: string, body?: unknown) => {
    const { restV1 } = await import("../api/rest/v1");
    const res = await restV1.request(path, {
      method,
      headers: { authorization: `Bearer ${key}`, "content-type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    return { status: res.status, body: (await res.json()) as Record<string, unknown> };
  };

  beforeAll(async () => {
    process.env.TELEMETRY_WAL_DIR = "off";
    ({ drop } = await createTestDatabase("emsapi"));
    db = (await import("../api/queries/connection")).getDb();
    await addProfile(db, "SIM-BESS", { controllable: { chargeDischargePowerKw: { address: 1, min: -40, max: 40, unit: "kW" } } });
    await addProfile(db, "SIM-PV", { verificationStatus: "draft", controllable: { activePowerLimitPct: { address: 60, min: 0, max: 100 } } });
    await addProfile(db, "SIM-METER");
    a = await side();
    b = await side();
    root = await addUser(db, null, "admin", { isSuperadmin: true });
  }, 60_000);
  afterAll(() => drop?.());

  const peak = (s: Side, over = {}) => ({ sourceMeterId: s.grid.id, bessMeterId: s.battery.id, thresholdKw: 100, maxDischargeKw: 40, ...over });

  it("a setting may only refer to devices and sites of the caller, on every way in", async () => {
    const op = await as(a.engineer);
    const { id } = await op.ems.peakShaving.create(peak(a, { minSoc: 15, sourceIncludesBess: false }));
    expect((await op.ems.peakShaving.list({}))[0]).toMatchObject({ minSoc: 15, sourceIncludesBess: false, orgId: a.org });
    // A battery that follows somebody else's meter, or somebody else's battery.
    await expect(op.ems.peakShaving.create(peak(a, { sourceMeterId: b.grid.id }))).rejects.toThrow("another organization");
    for (const patch of [{ bessMeterId: b.battery.id }, { sourceMeterId: b.grid.id }, { siteId: b.site }]) {
      await expect(op.ems.peakShaving.update({ id, patch })).rejects.toThrow("another organization");
    }
    await op.ems.peakShaving.update({ id, patch: { thresholdKw: 90, siteId: a.site } });
    await expect((await as(b.engineer)).ems.peakShaving.update({ id, patch: { thresholdKw: 1 } })).rejects.toThrow("another organization");
    await expect(op.ems.schedules.create({ meterId: b.battery.id, name: "x", dayOfWeekMask: 127, startMin: 0, endMin: 0, mode: "charge" })).rejects.toThrow(
      "another organization",
    );
    await expect(op.ems.gridLimits.upsert({ siteId: a.site, pccMeterId: b.grid.id, maxExportKw: 10 })).rejects.toThrow("another organization");
    await expect(op.ems.gridLimits.upsert({ siteId: b.site, pccMeterId: a.grid.id, maxExportKw: 10 })).rejects.toThrow("another organization");
    await expect(op.ems.gridLimits.addAsset({ siteId: a.site, meterId: b.pv.id, ratedKw: 10 })).rejects.toThrow("another organization");
    await expect((await as(a.viewer)).ems.peakShaving.create(peak(a))).rejects.toThrow();
    const rows = await db.select().from(emsPeakShaving);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ thresholdKw: 90, bessMeterId: a.battery.id, sourceMeterId: a.grid.id });
  });

  it("belongs to the organisation of its devices, also when a superadmin sets it up", async () => {
    const su = await as(root);
    await su.ems.schedules.create({ meterId: b.battery.id, name: "night", dayOfWeekMask: 127, startMin: 1320, endMin: 360, mode: "charge" });
    await su.ems.gridLimits.upsert({ siteId: b.site, pccMeterId: b.grid.id, maxExportKw: 10 });
    expect((await db.select().from(emsSchedules)).map((r) => r.orgId)).toEqual([b.org]);
    expect((await db.select().from(gridLimits)).map((r) => r.orgId)).toEqual([b.org]);
    expect(await (await as(b.viewer)).ems.schedules.list({})).toHaveLength(1);
    expect(await (await as(a.viewer)).ems.schedules.list({})).toEqual([]);
    await expect(su.ems.peakShaving.create(peak(a, { sourceMeterId: b.grid.id }))).rejects.toThrow("same organization");
  });

  it("shows what is going on, to those it concerns", async () => {
    await db.insert(emsDeviceState).values({ meterId: a.battery.id, channel: "power", target: 20, applied: 20, source: "peak", ref: "1", status: "ok" });
    const mine = await (await as(a.viewer)).ems.state();
    expect(mine).toEqual([expect.objectContaining({ meterName: a.battery.name, target: 20, applied: 20, source: "peak", status: "ok" })]);
    expect(await (await as(b.viewer)).ems.state()).toEqual([]);
    expect(await (await as(root)).ems.state()).toHaveLength(1);
    await expect((await as(null)).ems.state()).rejects.toThrow("Sign in first");

    const viewer = await as(a.viewer);
    // Also a battery that nobody has set up: here is where it is done.
    expect(await viewer.ems.batteries()).toEqual([
      { meterId: a.battery.id, meterName: a.battery.name, health: null, economics: null, power: { minKw: -40, maxKw: 40 }, canBeLimited: false, allowed: true },
    ]);

    const op = await as(a.engineer);
    await op.ems.gridLimits.addAsset({ siteId: a.site, meterId: a.pv.id, ratedKw: 10, priority: 1 });
    await op.ems.gridLimits.addAsset({ siteId: a.site, meterId: a.grid.id, ratedKw: 10 });
    expect(await op.ems.gridLimits.assets({ siteId: a.site })).toEqual([
      expect.objectContaining({ meterId: a.pv.id, canBeLimited: true, allowed: false }),
      expect.objectContaining({ meterId: a.grid.id, canBeLimited: false, allowed: true }),
    ]);
  });

  it("switching the optimizer off takes its plan back at once", async () => {
    const op = await as(a.engineer);
    const now = Date.now();
    await db.insert(emsPlans).values({
      meterId: a.battery.id, orgId: a.org, source: "tariff-optimizer", setpoints: [{ ts: new Date(now).toISOString(), kw: 30 }],
      validFrom: new Date(now - 60_000), validTo: new Date(now + 3_600_000),
    });
    const econ = { meterId: a.battery.id, maxPowerKw: 40, roundTripEfficiency: 0.9, minSocPct: 10, maxSocPct: 90, cycleCost: 0 };
    expect(await op.ems.economics.set({ ...econ, optimizerEnabled: false })).toEqual({ ok: true, notPlanned: null });
    expect((await db.select().from(emsPlans)).map((p) => p.status)).toEqual(["superseded"]);
    // Switched on, it says at once what is missing.
    expect(await op.ems.economics.set({ ...econ, optimizerEnabled: true })).toEqual({ ok: true, notPlanned: "no_nameplate" });
    await op.ems.health.setNameplate({ meterId: a.battery.id, nameplateKwh: 100 });
    expect((await op.ems.batteries())[0]).toMatchObject({ health: { nameplateKwh: 100 }, economics: { optimizerEnabled: true, minSocPct: 10 } });
  });

  describe("over REST", () => {
    it("takes the plan that the description gives as an example, and warns where it asks too much", async () => {
      const put = (over = {}) => rest(a.key, "PUT", `/devices/${a.battery.id}/ems-plan`, { ...PLAN_EXAMPLE, ...over });
      const ok = await put();
      expect(ok).toMatchObject({ status: 200, body: { status: "active", minSoc: 10, maxSoc: 95 } });
      expect(ok.body.warnings).toEqual(["setpoints beyond -40..40 kW will be limited to it"]);
      expect((await put({ setpoints: [{ ts: PLAN_EXAMPLE.validFrom, kw: 40 }] })).body.warnings).toEqual([]);
      const meter = await rest(a.key, "PUT", `/devices/${a.grid.id}/ems-plan`, PLAN_EXAMPLE);
      expect(meter.body.warnings).toEqual([expect.stringContaining("no power setpoint")]);
      expect((await rest(b.key, "PUT", `/devices/${a.battery.id}/ems-plan`, PLAN_EXAMPLE)).status).toBe(404);
    });

    it("takes prices, and replaces what was known about those hours", async () => {
      const tariff = async (orgId: number) => (await db.insert(tariffs).values({ name: "Market", orgId }).$returningId())[0].id;
      const mine = await tariff(a.org);
      await tariff(b.org);
      expect((await rest(a.key, "GET", "/tariffs")).body.tariffs).toEqual([expect.objectContaining({ id: mine, name: "Market", timezone: "UTC" })]);
      const listed = async () => (await (await as(a.viewer)).ems.tariffs.list()).map((t) => [t.id, t.lastPriceAt?.toISOString() ?? null]);
      expect(await listed()).toEqual([[mine, null]]);

      const put = (body: unknown, key = a.key) => rest(key, "PUT", `/tariffs/${mine}/prices`, body);
      expect(await put(PRICES_EXAMPLE)).toEqual({ status: 200, body: { imported: 2 } });
      const stored = async () =>
        (await db.select().from(tariffPrices).where(eq(tariffPrices.tariffId, mine)).orderBy(tariffPrices.hourStart)).map((p) => [
          p.hourStart.toISOString().slice(11, 16), p.importPrice, p.exportPrice, p.source,
        ]);
      expect(await stored()).toEqual([["00:00", 0.084, 0.061, "day-ahead"], ["01:00", 0.079, null, "day-ahead"]]);
      expect(await listed()).toEqual([[mine, "2026-08-13T01:00:00.000Z"]]);
      const quarters = [0, 15, 30, 45].map((m) => ({ start: `2026-08-13T01:${String(m).padStart(2, "0")}:00Z`, importPrice: -m / 1000 }));
      expect((await put({ prices: quarters })).body).toEqual({ imported: 4 });
      expect(await stored()).toEqual([
        ["00:00", 0.084, 0.061, "day-ahead"], ["01:00", 0, null, "api"], ["01:15", -0.015, null, "api"], ["01:30", -0.03, null, "api"], ["01:45", -0.045, null, "api"],
      ]);
      await put({ prices: [{ start: "2026-08-13T01:00:00Z", importPrice: 0.5 }] });
      expect((await stored()).slice(1)).toEqual([["01:00", 0.5, null, "api"]]);

      expect((await put(PRICES_EXAMPLE, b.key)).status).toBe(404);
      for (const bad of [null, { prices: [] }, { prices: [{ start: "yesterday", importPrice: 1 }] }, { prices: [{ start: "2026-08-13T01:00:00Z", importPrice: "1" }] }]) {
        expect((await put(bad)).status).toBe(400);
      }
      const readOnly = await addApiKey(db, a.org, null);
      expect((await put(PRICES_EXAMPLE, readOnly)).status).toBe(403);
      const noEms = await addApiKey(db, a.org, ["read", "control"]);
      expect((await put(PRICES_EXAMPLE, noEms)).status).toBe(403);
      expect(await db.$count(tariffPrices, and(eq(tariffPrices.tariffId, mine)))).toBe(2);
    });
  });
});
