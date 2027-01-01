// The rules about measurements: when an alarm is raised, once, and when it is
// over — with measurements balanced over two replicas, as in production.
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { asc, eq } from "drizzle-orm";
import { alarmBreachState, alarmNotifications, alarmRules, alarms, deviceValues, maintenanceWindows, meters, telemetry } from "@db/schema";
import type { InsertAlarmRule, Meter } from "@db/schema";
import { createTestDatabase, MYSQL_TEST_URL } from "./helpers/database";
import { addGateway, addMeter, addSite, loadMeter } from "./helpers/plant";
import { addOrg } from "./helpers/tenants";

// Not a whole second: the columns keep only those.
const T0 = Date.parse("2026-12-01T10:00:00.700Z");

describe.skipIf(!MYSQL_TEST_URL)("alarm rules", () => {
  let db: ReturnType<(typeof import("../api/queries/connection"))["getDb"]>;
  let drop: () => Promise<void>;
  let RuleWatch: (typeof import("../api/alarms/rules"))["RuleWatch"];
  let sweep: () => Promise<void>;
  let forgetMaintenance: () => void;
  let store: ReturnType<(typeof import("../api/telemetry"))["getTelemetryStore"]>;
  let watch: InstanceType<typeof RuleWatch>;
  let org: { a: number; b: number };
  let site: number;
  let meter: Meter;

  beforeAll(async () => {
    ({ drop } = await createTestDatabase("rules"));
    db = (await import("../api/queries/connection")).getDb();
    ({ RuleWatch } = await import("../api/alarms/rules"));
    const { alarmSweep } = await import("../api/alarms/sweep");
    sweep = () => alarmSweep(Date.now());
    ({ forgetMaintenance } = await import("../api/alarms/quiet"));
    store = (await import("../api/telemetry")).getTelemetryStore();
    org = { a: await addOrg(db), b: await addOrg(db) };
    site = await addSite(db, "UTC", org.a);
    meter = await addMeter(db, await addGateway(db, "json", site, org.a), "PEM3000", { name: "Main meter" });
  });
  afterAll(() => drop());
  beforeEach(async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(T0);
    for (const table of [alarms, alarmRules, alarmBreachState, alarmNotifications, maintenanceWindows, telemetry, deviceValues]) await db.delete(table);
    forgetMaintenance();
    watch = new RuleWatch();
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  const later = (seconds: number) => vi.setSystemTime(Date.now() + seconds * 1000);
  const addRule = async (over: Partial<InsertAlarmRule> = {}): Promise<number> => {
    const [{ id }] = await db
      .insert(alarmRules)
      .values({ name: "Overvoltage", metric: "voltageL1", operator: "gt", threshold: 253, severity: "warning", orgId: org.a, ...over })
      .$returningId();
    return id;
  };
  const sample = (voltageL1: number, on = watch, of = meter) => on.check(of, { voltageL1 });
  const all = () => db.select().from(alarms).orderBy(asc(alarms.id));
  const states = async () => (await all()).map((a) => a.status);

  it("raises one alarm for each time a value leaves its limits", async () => {
    await addRule();
    await sample(240);
    expect(await all()).toEqual([]);
    await sample(253.39999389648438);
    await sample(256);
    expect(await all()).toMatchObject([
      { status: "active", metric: "voltageL1", threshold: 253, message: "Overvoltage: Voltage L1 is 253.4 V, above 253 V", resolvedBy: null },
    ]);
    later(30);
    await sample(240);
    expect(await states()).toEqual(["resolved"]);
    expect(await db.select().from(alarmBreachState)).toEqual([]);
    await sample(255);
    expect(await states()).toEqual(["resolved", "active"]);
    await sample(Number.NaN); // says nothing
    expect(await states()).toEqual(["resolved", "active"]);
  });

  it("does not raise again what a person has closed while the value stays there", async () => {
    await addRule();
    await sample(255);
    const [alarm] = await all();
    const { closeAlarms } = await import("../api/alarms/system");
    await closeAlarms(eq(alarms.id, alarm.id), 7);
    expect(await all()).toMatchObject([{ status: "resolved", resolvedBy: 7 }]);
    later(60);
    await sample(255);
    await sample(255, new RuleWatch()); // nor after a restart
    expect(await states()).toEqual(["resolved"]);
    await sample(240);
    await sample(255);
    expect(await states()).toEqual(["resolved", "active"]);
  });

  it("waits for as long as the rule says, whichever replica sees the values", async () => {
    await addRule({ durationSec: 60 });
    const other = new RuleWatch();
    await sample(255);
    later(30);
    await sample(256, other);
    later(20);
    await sample(255, other);
    expect(await all()).toEqual([]);
    later(15);
    await sample(257, other); // its own first one was 35 s ago
    expect(await all()).toMatchObject([{ status: "active", message: "Overvoltage: Voltage L1 is 257 V, above 253 V for 1 min" }]);
    await sample(258);
    expect(await states()).toEqual(["active"]);

    // Too short for an alarm: the clock starts anew.
    await db.delete(alarms);
    await db.delete(alarmBreachState);
    later(60);
    await sample(255);
    later(40);
    await sample(240);
    later(6);
    await sample(255);
    later(40);
    await sample(255);
    expect(await all()).toEqual([]);
  });

  it("raises and ends an alarm once when both replicas see it at the same moment", async () => {
    await addRule();
    const replicas = [watch, new RuleWatch(), new RuleWatch(), new RuleWatch()];
    await Promise.all(replicas.map((r) => sample(240, r)));
    await Promise.all(replicas.flatMap((r) => [sample(255, r), sample(256, r)]));
    expect(await states()).toEqual(["active"]);
    later(10);
    await Promise.all(replicas.map((r) => sample(240, r)));
    expect(await states()).toEqual(["resolved"]);
  });

  it("notices what the other replica has done", async () => {
    await addRule();
    const other = new RuleWatch();
    await sample(240, other);
    await sample(255);
    later(10);
    await sample(240, other); // never saw it being raised
    expect(await states()).toEqual(["resolved"]);
    later(10);
    await sample(255, other);
    later(10);
    await sample(255);
    expect(await states()).toEqual(["resolved", "active"]);
  });

  it("holds for the devices it is about, and for nobody else's", async () => {
    const theirs = await addMeter(db, await addGateway(db, "json", undefined, org.b), "PEM3000");
    const second = await addMeter(db, await addGateway(db, "json", site, org.a), "PEM3000");
    const about = async () => (await all()).map((a) => [a.ruleId, a.meterId]);
    const ofOrg = await addRule();
    for (const m of [meter, second, theirs]) await sample(255, watch, m);
    expect(await about()).toEqual([
      [ofOrg, meter.id],
      [ofOrg, second.id],
    ]);

    for (const t of [alarms, alarmRules, alarmBreachState]) await db.delete(t);
    watch = new RuleWatch();
    const [ofDevice, ofAll] = [await addRule({ meterId: second.id }), await addRule({ orgId: null, threshold: 254 })];
    for (const m of [meter, second, theirs]) await sample(255, watch, m);
    expect(new Set((await about()).map(String))).toEqual(
      new Set([
        [ofAll, meter.id],
        [ofAll, second.id],
        [ofAll, theirs.id],
        [ofDevice, second.id],
      ].map(String)),
    );

    // Sold: the rule stays with the organisation that made it.
    for (const t of [alarms, alarmRules, alarmBreachState]) await db.delete(t);
    watch = new RuleWatch();
    const rule = await addRule({ meterId: second.id });
    await sample(255, watch, second);
    expect(await about()).toEqual([[rule, second.id]]);
    await db.update(meters).set({ orgId: org.b }).where(eq(meters.id, second.id));
    await sample(255, watch, await loadMeter(db, second.id));
    await sweep();
    expect(await states()).toEqual(["resolved"]);
    expect(await db.select().from(alarmBreachState)).toEqual([]);
  });

  describe("during planned work", () => {
    const window = (over: { orgId: number | null; siteId?: number | null }) =>
      db.insert(maintenanceWindows).values({ siteId: null, startsAt: new Date(T0 - 60_000), endsAt: new Date(T0 + 600_000), ...over });

    it("raises nothing at that site, and afterwards what still holds", async () => {
      await addRule();
      await window({ orgId: org.a, siteId: site });
      await sample(255);
      later(300);
      await sample(255);
      expect(await all()).toEqual([]);
      later(301); // it is over
      await sample(255);
      expect(await states()).toEqual(["active"]);
    });

    it("silences nobody else", async () => {
      await addRule();
      await window({ orgId: org.b }); // all sites, of the other organisation
      await window({ orgId: org.a, siteId: await addSite(db, "UTC", org.a) });
      await sample(255);
      expect(await states()).toEqual(["active"]);
    });

    it("silences everybody when the platform says so", async () => {
      await addRule();
      await window({ orgId: null });
      await sample(255);
      expect(await all()).toEqual([]);
    });
  });

  describe("about a value that does not change", () => {
    /** As the writer would have stored it, too. */
    const report = async (value: number, on = watch) => {
      await store.writeBatch([{ meterId: meter.id, ts: new Date(), values: { voltageL1: value } }]);
      await sample(value, on);
    };

    it("raises an alarm, keeps it over a restart, and ends it when the value moves", async () => {
      await addRule({ name: "Frozen", operator: "stuck", threshold: 600 });
      const changes = vi.spyOn(store, "lastChangeSince");
      changes.mockImplementation(async () => null);
      for (let i = 0; i < 10; i++) {
        await report(231.5);
        later(60);
      }
      expect(await all()).toEqual([]);
      expect(changes).not.toHaveBeenCalled(); // nothing suspicious so far
      await report(231.5);
      expect(await all()).toMatchObject([{ status: "active", message: "Frozen: Voltage L1 has not changed from 231.5 V for 10 min" }]);
      expect(changes).toHaveBeenCalledTimes(1);
      for (let i = 0; i < 5; i++) {
        later(60);
        await report(231.5);
      }
      expect(changes).toHaveBeenCalledTimes(1); // known: no question for every value

      const restarted = new RuleWatch();
      later(60);
      changes.mockRejectedValueOnce(new Error("the store is down"));
      await report(231.5, restarted);
      expect(await states()).toEqual(["active"]); // cannot tell: nothing changes
      await report(231.5, restarted);
      expect(await states()).toEqual(["active"]);
      later(60);
      await report(231.6, restarted);
      expect(await states()).toEqual(["resolved"]);
    });

    it("believes the stored values rather than its own when another replica has seen a change", async () => {
      await addRule({ operator: "stuck", threshold: 600 });
      vi.spyOn(store, "lastChangeSince").mockImplementation(async () => new Date(T0 + 300_000));
      for (let i = 0; i <= 14; i++) {
        await report(231.5);
        later(60);
      }
      expect(await all()).toEqual([]);
      await report(231.5); // ten minutes after that change
      expect(await states()).toEqual(["active"]);
    });
  });

  it("closes what a rule has raised when the rule goes, on every replica", async () => {
    const rule = await addRule();
    const other = new RuleWatch();
    await sample(240, other); // knows the rule for the next half minute
    await sample(255);
    expect(await states()).toEqual(["active"]);
    await db.update(alarmRules).set({ enabled: false }).where(eq(alarmRules.id, rule));
    await watch.forgetRule(rule, 7);
    expect(await all()).toMatchObject([{ status: "resolved", resolvedBy: 7 }]);
    await sample(255, other);
    await sample(255);
    expect(await states()).toEqual(["resolved"]);

    // One that a replica without this protection has raised all the same.
    await db.insert(alarms).values({ ruleId: rule, meterId: meter.id, metric: "voltageL1", message: "left over", severity: "info" });
    await sweep();
    expect(await states()).toEqual(["resolved", "resolved"]);
  });

  it("judges by a changed limit at once, on every replica", async () => {
    const rule = await addRule();
    const other = new RuleWatch();
    await sample(240, other);
    await db.update(alarmRules).set({ threshold: 260 }).where(eq(alarmRules.id, rule));
    watch.forgetRules();
    await sample(255);
    await sample(255, other); // by the old limit it would be an alarm
    expect(await all()).toEqual([]);
    await sample(261, other);
    expect(await all()).toMatchObject([{ message: "Overvoltage: Voltage L1 is 261 V, above 260 V" }]);
  });

  it("calls a quantity of a profile as the profile does", async () => {
    await addRule({ name: "Rack", metric: "rackTemp", threshold: 40 });
    await watch.check(meter, { rackTemp: 41.2 }, [
      { key: "rackTemp", label: "Rack temperature", address: 1, functionCode: 3, type: "u16", scale: 0.1, unit: "°C" },
    ]);
    expect(await all()).toMatchObject([{ message: "Rack: Rack temperature is 41.2 °C, above 40 °C" }]);
  });
});
