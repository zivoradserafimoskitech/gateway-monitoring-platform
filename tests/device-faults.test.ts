// Alarms about what devices say of themselves — with their messages balanced
// over two replicas, as in production.
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { and, asc, eq } from "drizzle-orm";
import type { RegisterDef } from "@contracts/modbus";
import type { States } from "@contracts/profiles";
import { serverMessage } from "@contracts/server-texts";
import { alarmNotifications, alarmRules, alarms, deviceFaults, maintenanceWindows } from "@db/schema";
import type { DeviceProfile, Meter } from "@db/schema";
import { createTestDatabase, MYSQL_TEST_URL } from "./helpers/database";
import { addGateway, addMeter, addSite } from "./helpers/plant";
import { addOrg, addUser, as } from "./helpers/tenants";

const T0 = Date.parse("2026-12-01T10:00:00.700Z");
const STATES: States = {
  statusCode: { texts: [{ code: 1, text: "Running" }, { code: 3, text: "Fault", level: "critical" }] },
  faultCode: { texts: [{ code: 0, text: "No fault" }, { code: 2032, text: "No grid", level: "warning" }, { code: 2064, text: "Overtemperature", level: "critical" }], others: "info" },
  cabinetFlags: { bits: true, texts: [{ code: 7, text: "Door open", level: "warning" }, { code: 9, text: "Manual shutdown" }], others: "warning" },
};
const register = (key: string): RegisterDef => ({ key, label: `${key} of ours`, address: 1, functionCode: 3, type: "u16", scale: 1, unit: "" });

describe.skipIf(!MYSQL_TEST_URL)("faults that devices report", () => {
  let db: ReturnType<(typeof import("../api/queries/connection"))["getDb"]>;
  let drop: () => Promise<void>;
  let faults: typeof import("../api/alarms/faults");
  let asProfile: (typeof import("../api/ingest/fleet"))["asProfile"];
  let forgetMaintenance: () => void;
  let org: number;
  let site: number;
  let device: Meter;
  let other: Meter;
  let here: InstanceType<(typeof import("../api/alarms/faults"))["FaultWatch"]>;
  let there: InstanceType<(typeof import("../api/alarms/faults"))["FaultWatch"]>;

  beforeAll(async () => {
    process.env.TELEMETRY_WAL_DIR = "off";
    ({ drop } = await createTestDatabase("faults"));
    db = (await import("../api/queries/connection")).getDb();
    faults = await import("../api/alarms/faults");
    ({ asProfile } = await import("../api/ingest/fleet"));
    ({ forgetMaintenance } = await import("../api/alarms/quiet"));
    org = await addOrg(db);
    site = await addSite(db, "UTC", org);
    const gateway = await addGateway(db, "json", site, org);
    device = await addMeter(db, gateway, "INV", { name: "Roof" });
    other = await addMeter(db, gateway, "INV", { name: "Hall" });
  });
  afterAll(() => drop?.());
  beforeEach(async () => {
    vi.useFakeTimers({ toFake: ["Date"], now: T0 });
    for (const table of [alarms, deviceFaults, alarmNotifications, alarmRules, maintenanceWindows]) await db.delete(table);
    forgetMaintenance();
    here = new faults.FaultWatch();
    there = new faults.FaultWatch();
  });
  afterEach(() => void vi.useRealTimers());

  const profile = (states: States | null = STATES) =>
    asProfile({ id: 1, model: "INV", orgId: null, deviceType: "inverter", brand: null, registerMap: [register("statusCode"), register("faultCode"), register("cabinetFlags")], derived: null, states, dischargePositive: null } as unknown as DeviceProfile);
  const says = (values: Record<string, number>, by = here, of = device, states: States | null = STATES) => by.check(of, profile(states), values);
  const later = (seconds: number) => vi.setSystemTime(Date.now() + seconds * 1000);
  const all = () => db.select().from(alarms).orderBy(asc(alarms.id));
  const brief = async () => (await all()).map((a) => [a.metric, a.status, a.severity, a.message]);
  const known = async () => (await db.select({ m: deviceFaults.meterId, f: deviceFaults.metric }).from(deviceFaults)).map((r) => `${r.m === device.id ? "roof" : "hall"}:${r.f}`).sort();

  it("raise an alarm without anybody having made a rule, and it is over when the device says so", async () => {
    await says({ statusCode: 1, faultCode: 0, cabinetFlags: 0 });
    expect(await brief()).toEqual([]);
    await says({ statusCode: 3, faultCode: 2032, cabinetFlags: 0 });
    expect(await all()).toMatchObject([
      { metric: "statusCode.3", status: "active", severity: "critical", value: 3, ruleId: null, meterId: device.id, gatewayId: device.gatewayId, message: "The device reports: Fault (code 3)" },
      { metric: "faultCode.2032", status: "active", severity: "warning", value: 2032, message: "The device reports: No grid (code 2032)" },
    ]);
    expect(await known()).toEqual(["roof:faultCode.2032", "roof:statusCode.3"]);
    later(60);
    await says({ statusCode: 3, faultCode: 2032, cabinetFlags: 0 }); // still
    expect(await brief()).toHaveLength(2);
    await says({ statusCode: 1, faultCode: 2064 }); // another one instead
    expect(await brief()).toEqual([
      ["statusCode.3", "resolved", "critical", "The device reports: Fault (code 3)"],
      ["faultCode.2032", "resolved", "warning", "The device reports: No grid (code 2032)"],
      ["faultCode.2064", "active", "critical", "The device reports: Overtemperature (code 2064)"],
    ]);
    expect((await all())[0]).toMatchObject({ resolvedBy: null, resolvedAt: new Date("2026-12-01T10:01:01Z") } /* whole seconds are kept */);
    expect(await known()).toEqual(["roof:faultCode.2064"]);
  });

  it("are one alarm, whichever replica sees the device", async () => {
    await Promise.all([says({ faultCode: 2032 }), says({ faultCode: 2032 }, there), says({ faultCode: 2032 }, there, other)]);
    expect(await brief()).toHaveLength(2); // one for each device
    later(6); // what the other one has done is known by then
    for (const by of [there, here, there]) await says({ faultCode: 2032 }, by);
    expect(await brief()).toHaveLength(2);
    await says({ faultCode: 0 }, there); // ended by the one, which had not raised it
    later(6);
    await says({ faultCode: 0 });
    expect((await all()).filter((a) => a.meterId === device.id).map((a) => a.status)).toEqual(["resolved"]);
    expect(await known()).toEqual(["hall:faultCode.2032"]);
    // And once more.
    await says({ faultCode: 2032 });
    expect((await all()).filter((a) => a.meterId === device.id).map((a) => a.status)).toEqual(["resolved", "active"]);
  });

  it("are several at once when every bit is one", async () => {
    await says({ cabinetFlags: 2 ** 7 + 2 ** 9 + 2 ** 20 });
    expect(await brief()).toEqual([
      ["cabinetFlags.7", "active", "warning", "The device reports: Door open (bit 7)"],
      // Its number is all that is known; the one that is no fault is not there.
      ["cabinetFlags.20", "active", "warning", "The device reports: cabinetFlags of ours (bit 20)"],
    ]);
    later(5);
    await says({ cabinetFlags: 2 ** 20 });
    expect((await brief()).map(([m, s]) => [m, s])).toEqual([["cabinetFlags.7", "resolved"], ["cabinetFlags.20", "active"]]);
  });

  it("are told by their number when nobody knows what it means", async () => {
    await says({ faultCode: 911 });
    const [alarm] = await all();
    expect([alarm.severity, alarm.message]).toEqual(["info", "The device reports: Fault (code 911)"]);
    expect(serverMessage(alarm.message, "mk")).toBe("Уредот јавува: Дефект (код 911)");
  });

  it("go on when a message does not speak of them", async () => {
    await says({ faultCode: 2032 });
    await says({ activePowerKw: 5 });
    await says({ statusCode: 1 });
    expect((await brief()).map(([, s]) => s)).toEqual(["active"]);
  });

  it("do not come back after a person has closed the alarm, until the device gets into it again", async () => {
    await says({ faultCode: 0 }, there); // this one has just looked: there was none
    await says({ faultCode: 2032 });
    const [alarm] = await all();
    const person = await addUser(db, org, "operator");
    await (await as(person)).alarms.resolve({ id: alarm.id });
    await says({ faultCode: 2032 }, there);
    for (const by of [here, there, new faults.FaultWatch()]) {
      later(10);
      await says({ faultCode: 2032 }, by);
    }
    expect(await all()).toMatchObject([{ status: "resolved", resolvedBy: person.id }]);
    await says({ faultCode: 0 });
    expect(await all()).toMatchObject([{ status: "resolved", resolvedBy: person.id }]);
    await says({ faultCode: 2032 });
    expect((await brief()).map(([, s]) => s)).toEqual(["resolved", "active"]);
  });

  it("are not told during planned work, but after it if the device still says them", async () => {
    await db.insert(maintenanceWindows).values({ orgId: org, siteId: site, startsAt: new Date(T0 - 60_000), endsAt: new Date(T0 + 600_000), note: "Work" });
    forgetMaintenance();
    await says({ faultCode: 2032 });
    expect([await brief(), await known()]).toEqual([[], []]);
    later(660);
    await says({ faultCode: 2032 });
    expect((await brief()).map(([m, s]) => [m, s])).toEqual([["faultCode.2032", "active"]]);
  });

  it("are over when the profile does not know them any more", async () => {
    await says({ faultCode: 2032, statusCode: 3 });
    const without: States = { statusCode: STATES.statusCode };
    later(6);
    await says({ faultCode: 2032, statusCode: 3 }, there, device, without);
    expect((await brief()).map(([m, s]) => [m, s])).toEqual([["statusCode.3", "active"], ["faultCode.2032", "resolved"]].sort((a) => (a[0] === "statusCode.3" ? -1 : 1)));
    later(6);
    await says({ faultCode: 2032, statusCode: 3 }, here, device, null);
    expect((await brief()).every(([, s]) => s === "resolved")).toBe(true);
    expect(await known()).toEqual([]);
  });

  it("have nothing to do with the alarms of rules and of the connection", async () => {
    const [{ id: rule }] = await db.insert(alarmRules).values({ name: "Mine", metric: "faultCode", operator: "gt", threshold: 0, orgId: org }).$returningId();
    await db.insert(alarms).values([
      { ruleId: rule, meterId: device.id, metric: "faultCode", message: "mine", severity: "info", status: "active" },
      { meterId: device.id, metric: "offline", message: "gone", severity: "warning", status: "active" },
    ]);
    await says({ faultCode: 2032 });
    later(6);
    await says({ faultCode: 0 }, there);
    expect((await brief()).map(([m, s]) => `${m} ${s}`).sort()).toEqual(["faultCode active", "faultCode.2032 resolved", "offline active"]);
  });

  it("are finished when the record of an open alarm is all that is left", async () => {
    // A replica that stopped half-way, or a table that was cleared by hand.
    await says({ faultCode: 2032 });
    await db.delete(deviceFaults);
    later(6);
    await says({ faultCode: 2032 }, there);
    expect(await brief()).toHaveLength(1);
    await says({ faultCode: 0 }, there);
    expect((await brief()).map(([, s]) => s)).toEqual(["resolved"]);
  });

  it("go with the device", async () => {
    const gone = await addMeter(db, (await import("./helpers/plant").then((p) => p.addGateway(db, "json", site, org))), "INV");
    await says({ faultCode: 2032 }, here, gone);
    const { forgetDevices } = await import("../api/orgs/removal");
    await forgetDevices([gone.id]);
    expect(await db.select().from(deviceFaults).where(eq(deviceFaults.meterId, gone.id))).toEqual([]);
    expect(await db.select().from(alarms).where(and(eq(alarms.meterId, gone.id)))).toEqual([]);
  });
});
