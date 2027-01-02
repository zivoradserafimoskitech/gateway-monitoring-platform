// The energy controller on a small site: a real database, real Modbus TCP, a
// simulated battery, inverter and grid meter that react to what they are told.
// What it decides is tested in api/ems/*.test.ts; here it is whether the
// devices get it, keep getting it, and are let go again.
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { and, eq, inArray } from "drizzle-orm";
import {
  alarms, batteryEconomics, batteryHealth, commands, curtailmentAssets, deviceProfiles, deviceValues, emsDeviceState, emsPeakShaving, emsPlans, emsSchedules,
  gridLimits, meters, tariffPeriods, tariffs, telemetry,
} from "@db/schema";
import type { Gateway, Meter } from "@db/schema";
import type { TelemetryRow } from "../api/telemetry/types";
import { createTestDatabase, MYSQL_TEST_URL } from "./helpers/database";
import { addGateway, addMeter, addProfile, addSite, loadMeter } from "./helpers/plant";
import { serveTcp, SimDevice, type SimServer } from "./helpers/sim-device";

process.env.MODBUS_TIMEOUT_MS = "300";
process.env.EMS_TICK_S = "30";
process.env.EMS_SETTLE_S = "10";
const TICK_MS = 30_000;

describe.skipIf(!MYSQL_TEST_URL)("the energy controller on a site", () => {
  let drop: () => Promise<void>;
  let db: ReturnType<typeof import("../api/queries/connection").getDb>;
  let controller: typeof import("../api/ems/controller");
  let stop: typeof import("../api/control/stop");
  let execute: typeof import("../api/control/execute");
  let store: ReturnType<(typeof import("../api/telemetry"))["getTelemetryStore"]>;

  let server: SimServer;
  let battery: SimDevice;
  let inverter: SimDevice;
  let gateway: Gateway;
  let bess: Meter;
  let pv: Meter;
  let grid: Meter;
  let siteId: number;
  /** What the site uses and what the sun gives, kW. */
  let site: { load: number; sun: number };

  const batteryKw = () => (battery.registers.get(50) ?? 0) / 10 - (battery.registers.get(51) ?? 0) / 10;
  const pvKw = () => Math.min(site.sun, inverter.registers.get(60) ?? 100);
  const gridKw = () => site.load - batteryKw() - pvKw();

  /** The devices report, then the controller takes its turn. */
  const round = async (report: { grid?: boolean; soc?: number | null } = {}): Promise<void> => {
    const ts = new Date();
    const rows: TelemetryRow[] = [
      { meterId: pv.id, ts, values: { activePowerKw: pvKw() } },
      { meterId: bess.id, ts, values: { batteryPowerKw: batteryKw(), ...(report.soc === null ? {} : { socPercent: report.soc ?? 50 }) } },
      ...(report.grid === false ? [] : [{ meterId: grid.id, ts, values: { activePowerKw: gridKw() } }]),
    ];
    await store.writeBatch(rows);
    vi.setSystemTime(Date.now() + 100);
    await controller.emsTick();
    vi.setSystemTime(Date.now() + TICK_MS);
  };
  const state = async (meterId: number) =>
    (await db.select().from(emsDeviceState).where(eq(emsDeviceState.meterId, meterId)))[0];
  const openAlarms = async () =>
    (await db.select().from(alarms).where(inArray(alarms.status, ["active", "acknowledged"]))).map((a) => `${a.metric}:${a.meterId}`);
  const schedule = (over: Partial<typeof emsSchedules.$inferInsert> = {}) =>
    db.insert(emsSchedules).values({
      meterId: bess.id, name: "s", dayOfWeekMask: 127, startMin: 0, endMin: 0, mode: "discharge", targetKw: 20, orgId: 1, ...over,
    });

  beforeAll(async () => {
    ({ drop } = await createTestDatabase("ems"));
    db = (await import("../api/queries/connection")).getDb();
    controller = await import("../api/ems/controller");
    stop = await import("../api/control/stop");
    execute = await import("../api/control/execute");
    store = (await import("../api/telemetry")).getTelemetryStore();
    // A battery with a register for each direction, in 0.1 kW, and an inverter
    // that takes a limit in percent.
    await addProfile(db, "SIM-BESS", {
      controllable: {
        dischargePowerKw: { address: 50, min: 0, max: 60, scale: 10, unit: "kW" },
        chargePowerKw: { address: 51, min: 0, max: 60, scale: 10, unit: "kW" },
        heartbeat: { address: 90, min: 0, max: 1 },
      },
      dischargePositive: true,
    });
    await addProfile(db, "SIM-PV", { controllable: { activePowerLimitPct: { address: 60, min: 0, max: 100, unit: "%" } } });
    await addProfile(db, "SIM-METER");
    siteId = await addSite(db);
    gateway = await addGateway(db, "tcp", siteId);
  }, 60_000);
  afterAll(() => drop?.());

  beforeEach(async () => {
    // Only the clock is simulated: the database and the sockets are real.
    vi.useFakeTimers({ toFake: ["Date"], now: Date.parse("2026-12-01T10:00:00Z") });
    battery = new SimDevice();
    inverter = new SimDevice();
    inverter.registers.set(60, 100);
    server = await serveTcp({ 1: battery, 2: inverter });
    site = { load: 50, sun: 0 };
    for (const t of [meters, emsSchedules, emsPeakShaving, gridLimits, curtailmentAssets, emsDeviceState, alarms, commands, telemetry, deviceValues]) await db.delete(t);
    const at = { host: "127.0.0.1", port: server.port, siteId };
    bess = await addMeter(db, gateway, "SIM-BESS", { ...at, unitId: 1 });
    pv = await addMeter(db, gateway, "SIM-PV", { ...at, unitId: 2 });
    grid = await addMeter(db, gateway, "SIM-METER", { siteId });
  });
  afterEach(async () => {
    vi.useRealTimers();
    await server.close();
  });

  it("runs a schedule, and stops the battery when the window ends", async () => {
    await schedule({ startMin: 600, endMin: 602 }); // 10:00–10:02
    await round();
    expect(batteryKw()).toBe(20);
    expect(await state(bess.id)).toMatchObject({ target: 20, applied: 20, source: "schedule", status: "ok" });
    await round();
    await round();
    // Told once, not every round.
    expect(battery.writes.filter((w) => w.value !== 0)).toHaveLength(1);
    await round();
    expect(batteryKw()).toBe(20);
    await round(); // 10:02
    expect(batteryKw()).toBe(0);
    await round();
    expect(await state(bess.id)).toBeUndefined();
    const log = await db.select().from(commands).where(eq(commands.meterId, bess.id)).orderBy(commands.id);
    expect(log.map((c) => `${c.origin} ${c.controlKey}=${c.controlValue} ${c.status}`)).toEqual([
      expect.stringMatching(/^schedule:\d+ chargePowerKw=0 ok$/),
      expect.stringMatching(/^schedule:\d+ dischargePowerKw=20 ok$/),
      "release chargePowerKw=0 ok",
      "release dischargePowerKw=0 ok",
    ]);
  });

  it("changes direction without ever asking for both", async () => {
    await schedule({ mode: "discharge" });
    await round();
    await db.update(emsSchedules).set({ mode: "charge" });
    await round();
    expect(batteryKw()).toBe(-20);
    expect(battery.writes.slice(-2)).toEqual([{ address: 50, value: 0 }, { address: 51, value: 200 }]);
  });

  it("stops what it started, even when the process that started it is gone", async () => {
    await schedule();
    await round();
    await db.delete(emsSchedules);
    // Another replica takes over; all it has is the database.
    vi.resetModules();
    const other = await import("../api/ems/controller");
    await other.emsTick();
    expect(batteryKw()).toBe(0);
  });

  it("shaves a peak as far as needed, and gives the battery back afterwards", async () => {
    await db.insert(emsPeakShaving).values({
      siteId, sourceMeterId: grid.id, bessMeterId: bess.id, thresholdKw: 100, hysteresisKw: 10, maxDischargeKw: 50, orgId: 1,
    });
    site.load = 130;
    await round();
    expect(gridKw()).toBeCloseTo(95, 0);
    const told = battery.writes.length;
    for (let i = 0; i < 5; i++) await round();
    expect(gridKw()).toBeCloseTo(95, 0); // it does not oscillate, or pile up
    expect(battery.writes.length).toBe(told);
    site.load = 145;
    await round();
    expect(gridKw()).toBeCloseTo(95, 0);
    site.load = 60;
    await round();
    expect(batteryKw()).toBe(0);
    await round();
    expect(await state(bess.id)).toBeUndefined();
  });

  it("keeps the export inside the limit, and gives the production back", async () => {
    await db.insert(gridLimits).values({ siteId, pccMeterId: grid.id, maxExportKw: 30, deadbandKw: 4, maxStepKw: 50, orgId: 1 });
    await db.insert(curtailmentAssets).values({ siteId, meterId: pv.id, priority: 1, ratedKw: 100 });
    site = { load: 10, sun: 90 };
    for (let i = 0; i < 4; i++) await round();
    expect(-gridKw()).toBeLessThanOrEqual(30);
    expect(-gridKw()).toBeGreaterThan(24);
    expect((await db.select().from(gridLimits))[0].curtailKw).toBeGreaterThan(50);
    // A cloud: the limit is no longer needed, and is lifted step by step.
    site = { load: 120, sun: 30 };
    for (let i = 0; i < 5; i++) await round();
    expect(inverter.registers.get(60)).toBe(100);
    // Without the setting nobody holds the inverter back.
    site = { load: 10, sun: 90 };
    for (let i = 0; i < 4; i++) await round();
    expect(inverter.registers.get(60)).toBeLessThan(100);
    await db.delete(gridLimits);
    await round();
    expect(inverter.registers.get(60)).toBe(100);
  });

  it("carries out a tariff plan over a day, starting from what is in the battery", async () => {
    const { optimizeBattery, optimizerSweep } = await import("../api/ems/optimizer");
    const [{ id: tariffId }] = await db.insert(tariffs).values({ name: "TOU", siteId, timezone: "UTC", orgId: 1 }).$returningId();
    await db.insert(tariffPeriods).values([
      { tariffId, startMin: 0, endMin: 0, importPrice: 0.2 },
      { tariffId, startMin: 0, endMin: 360, importPrice: 0.1 },
      { tariffId, startMin: 1020, endMin: 1260, importPrice: 0.4 },
    ]);
    await db.insert(batteryHealth).values({ meterId: bess.id, nameplateKwh: 100, orgId: 1 });
    await db.insert(batteryEconomics).values({
      meterId: bess.id, maxPowerKw: 50, roundTripEfficiency: 0.9, minSocPct: 10, maxSocPct: 90, cycleCost: 0, optimizerEnabled: true, orgId: 1,
    });
    const plans = () => db.select().from(emsPlans).where(eq(emsPlans.meterId, bess.id)).orderBy(emsPlans.id);
    try {
      vi.setSystemTime(Date.parse("2026-12-01T00:00:00Z"));
      expect((await optimizeBattery(bess.id)).skipped).toBe("no_soc");
      let soc = 30;
      let bought = 0;
      let earned = 0;
      for (let quarter = 0; quarter < 96; quarter++) {
        await store.writeBatch([{ meterId: bess.id, ts: new Date(), values: { socPercent: soc } }]);
        vi.setSystemTime(Date.now() + 1000);
        expect(await optimizerSweep()).toEqual({ planned: 1, skipped: 0 });
        vi.setSystemTime(Date.now() + 1000);
        await controller.emsTick();
        const kwh = batteryKw() / 4;
        soc -= kwh > 0 ? kwh / Math.sqrt(0.9) : kwh * Math.sqrt(0.9);
        const price = quarter < 24 ? 0.1 : quarter >= 68 && quarter < 84 ? 0.4 : 0.2;
        if (kwh < 0) bought -= kwh * price;
        else earned += kwh * price;
        expect(soc).toBeGreaterThan(9.5);
        expect(soc).toBeLessThan(90.5);
        vi.setSystemTime(Date.parse("2026-12-01T00:00:00Z") + (quarter + 1) * 900_000);
      }
      // 60 kWh in at the night price, all 80 out at the peak price.
      expect(bought).toBeCloseTo((60 / Math.sqrt(0.9)) * 0.1, 0);
      expect(earned).toBeCloseTo(80 * Math.sqrt(0.9) * 0.4, 0);
      expect(soc).toBeCloseTo(10, 0);

      // Without a state of charge the last plan stays; a plan from outside
      // comes first; without the permission to plan nothing is left active.
      const active = async () => (await plans()).filter((p) => p.status === "active").map((p) => p.source);
      vi.setSystemTime(Date.now() + 20 * 60_000);
      expect((await optimizeBattery(bess.id)).skipped).toBe("no_soc");
      expect(await active()).toEqual(["tariff-optimizer"]);
      await store.writeBatch([{ meterId: bess.id, ts: new Date(), values: { socPercent: 50 } }]);
      const hour = { validFrom: new Date(), validTo: new Date(Date.now() + 3_600_000) };
      await db.insert(emsPlans).values({ meterId: bess.id, orgId: 1, source: "erp", setpoints: [{ ts: new Date().toISOString(), kw: 5 }], ...hour });
      expect((await optimizeBattery(bess.id)).skipped).toBe("other_plan");
      expect(await active()).toEqual(["erp"]);
      await db.delete(emsPlans).where(eq(emsPlans.source, "erp"));
      expect((await optimizeBattery(bess.id)).skipped).toBeNull();
      await db.delete(tariffs);
      expect((await optimizeBattery(bess.id)).skipped).toBe("no_tariff");
      expect(await active()).toEqual([]);
    } finally {
      for (const t of [tariffs, tariffPeriods, batteryHealth, batteryEconomics, emsPlans]) await db.delete(t);
    }
  }, 60_000);

  it("raises an alarm when a battery does not take its setpoint, and ends it when it does", async () => {
    await schedule();
    battery.refuse = (fc) => (fc === 6 ? 4 : null);
    await round();
    expect(await state(bess.id)).toMatchObject({ target: 20, applied: null, status: "failed", attempts: 1 });
    await round();
    expect(await openAlarms()).toEqual([]);
    for (let i = 0; i < 3; i++) await round();
    expect(await openAlarms()).toEqual([`emsControlFailed:${bess.id}`]);
    battery.refuse = () => null;
    for (let i = 0; i < 9; i++) await round();
    expect(batteryKw()).toBe(20);
    expect(await openAlarms()).toEqual([]);
  });

  it("goes on trying to stop a battery that it cannot reach", async () => {
    await schedule();
    await round();
    battery.silent = true;
    battery.onWrite = () => undefined; // the bus is cut
    await db.delete(emsSchedules);
    for (let i = 0; i < 6; i++) await round();
    expect(batteryKw()).toBe(20);
    expect(await state(bess.id)).toMatchObject({ target: 0, applied: 20, source: "release", status: "failed" });
    expect(await openAlarms()).toEqual([`emsControlFailed:${bess.id}`]);
    battery.silent = false;
    battery.onWrite = (address, value) => void battery.registers.set(address, value);
    for (let i = 0; i < 40 && batteryKw() !== 0; i++) await round();
    expect(batteryKw()).toBe(0);
    await round();
    expect(await state(bess.id)).toBeUndefined();
    expect(await openAlarms()).toEqual([]);
  }, 30_000);

  it("respects an emergency stop, and tidies up when it is released", async () => {
    await schedule();
    await db.insert(gridLimits).values({ siteId, pccMeterId: grid.id, maxExportKw: 30, deadbandKw: 4, maxStepKw: 50, orgId: 1 });
    await db.insert(curtailmentAssets).values({ siteId, meterId: pv.id, priority: 1, ratedKw: 100 });
    await round();
    expect(batteryKw()).toBe(20);
    expect(await stop.emergencyStop(bess, 7, "smoke")).toMatchObject({ stopped: true, detail: expect.stringContaining("dischargePowerKw → 0") });
    expect(await stop.emergencyStop(pv, 7, "smoke")).toMatchObject({ stopped: true });
    expect([batteryKw(), pvKw()]).toEqual([0, 0]);
    for (let i = 0; i < 4; i++) await round();
    expect(batteryKw()).toBe(0);
    await expect(execute.executeAndLog(await loadMeter(db, bess.id), "dischargePowerKw", 5, 7)).rejects.toThrow("emergency stop");
    await stop.releaseStop(bess, 7);
    await stop.releaseStop(pv, 7);
    site.load = 200;
    await round();
    expect(batteryKw()).toBe(20); // its schedule still holds
    await round();
    expect(inverter.registers.get(60)).toBe(100); // not left at 0 %
  });

  it("tells the person when the stop has not reached the device, and keeps trying", async () => {
    await schedule();
    await round();
    battery.silent = true;
    battery.onWrite = () => undefined;
    const res = await stop.emergencyStop(bess, 7, null);
    expect(res).toMatchObject({ stopped: false, detail: expect.stringContaining("NOT confirmed at zero") });
    expect((await loadMeter(db, bess.id)).controlLockedAt).not.toBeNull();
    battery.silent = false;
    battery.onWrite = (address, value) => void battery.registers.set(address, value);
    await round();
    expect(batteryKw()).toBe(0);
    expect(await state(bess.id)).toMatchObject({ source: "stop", status: "ok" });
  });

  it("lets a person take over, until automation wants the battery again", async () => {
    await schedule({ startMin: 600, endMin: 601 });
    await round();
    await execute.executeAndLog(bess, "dischargePowerKw", 12, 7);
    expect(await state(bess.id)).toMatchObject({ status: "manual" });
    vi.setSystemTime(Date.parse("2026-12-01T10:05:00Z")); // the window is over
    await round();
    expect(batteryKw()).toBe(12);
    expect(await state(bess.id)).toBeUndefined();
  });

  it("tells people when the connection stays over its limit", async () => {
    await db.insert(gridLimits).values({ siteId, pccMeterId: grid.id, maxImportKw: 40, deadbandKw: 4, maxStepKw: 50, orgId: 1 });
    for (let i = 0; i < 5; i++) await round();
    expect(await openAlarms()).toEqual([]);
    for (let i = 0; i < 4; i++) await round();
    expect(await openAlarms()).toEqual([`gridLimitExceeded:${grid.id}`]);
    const [alarm] = await db.select().from(alarms);
    expect(alarm).toMatchObject({ value: 50, threshold: 40, message: "The grid connection takes 10 kW more than its limit of 40 kW, for 3 min now" });
    site.load = 30;
    await round();
    expect(await openAlarms()).toEqual([]);
  });

  it("refreshes the watchdog only while it controls the device", async () => {
    await db.update(deviceProfiles).set({ watchdog: { key: "heartbeat", value: 1, intervalMs: 5000, deviceTimeoutMs: 30_000 } }).where(eq(deviceProfiles.model, "SIM-BESS"));
    const beats = () => battery.writes.filter((w) => w.address === 90).length;
    try {
      await round();
      expect(await controller.refreshWatchdogs()).toBe(0); // nobody commands it
      await schedule();
      await round();
      expect(await controller.refreshWatchdogs()).toBe(1);
      expect(await controller.refreshWatchdogs(Date.now() + 1000)).toBe(0); // not due yet
      expect(await controller.refreshWatchdogs(Date.now() + 6000)).toBe(1);
      expect(beats()).toBe(2);
      // The rounds have stopped: the battery must find out that it is alone.
      expect(await controller.refreshWatchdogs(Date.now() + 5 * 60_000)).toBe(0);
      const refreshes = await db.select().from(commands).where(and(eq(commands.meterId, bess.id), eq(commands.controlKey, "heartbeat")));
      expect(refreshes).toEqual([]); // not a command anybody gave
    } finally {
      await db.update(deviceProfiles).set({ watchdog: null }).where(eq(deviceProfiles.model, "SIM-BESS"));
    }
  });
});
