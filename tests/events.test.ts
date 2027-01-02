// What has happened, in one order: what is put down about the states of devices
// (both stores give the same), and how it is read together with alarms and
// commands. That alarms and commands get their times is tested where they are
// made: alarm-rules, device-faults, control-lock, ems-live.
import { Hono } from "hono";
import { asc, eq, gte } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { EVENT_KINDS, eventText, type PlantEvent } from "@contracts/events";
import type { StateDef } from "@contracts/profiles";
import { alarmNotifications, alarms, auditLog, commands, emsPlans, meters, sites, stateChanges, webhookDeliveries } from "@db/schema";
import type { Gateway, InsertCommand, Meter, User } from "@db/schema";
import type { TelemetryRow } from "../api/telemetry/types";
import { MYSQL_TEST_URL, createTestDatabase } from "./helpers/database";
import { addGateway, addMeter, addProfile, addSite } from "./helpers/plant";
import { addApiKey, addOrg, addUser, as } from "./helpers/tenants";
import { TIMESCALE_TEST_URL, createTimescaleDatabase } from "./helpers/timescale";

const SEC = 1000;
const MIN = 60 * SEC;
const QUARTER = 15 * MIN;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;

const MODE: StateDef = {
  texts: [
    { code: 1, text: "Standby" },
    { code: 2, text: "Running" },
    { code: 9, text: "Fault", level: "critical" },
  ],
};
const DOORS: StateDef = {
  bits: true,
  texts: [
    { code: 0, text: "Door open", level: "warning" },
    { code: 3, text: "Insulation fault", level: "critical" },
  ],
};
const registers = (...keys: string[]) => keys.map((key, i) => ({ key, label: key === "doors" ? "Cabinet" : key, unit: "", address: i, fc: 3, type: "u16" }) as never);
const profile = { registerMap: registers("statusCode", "doors", "activePowerKw"), states: { statusCode: MODE, doors: DOORS } };

for (const kind of ["mysql", "timescale"] as const) {
  describe.skipIf(!MYSQL_TEST_URL || (kind === "timescale" && !TIMESCALE_TEST_URL))(`states put down from measurements in ${kind}`, () => {
    let mysql: Awaited<ReturnType<typeof createTestDatabase>>;
    let timescale: Awaited<ReturnType<typeof createTimescaleDatabase>> | undefined;
    let store: ReturnType<(typeof import("../api/telemetry/store"))["getTelemetryStore"]>;
    let states: typeof import("../api/events/states");
    let upkeep: (typeof import("../api/telemetry/upkeep"))["upkeep"];
    let db: ReturnType<(typeof import("../api/queries/connection"))["getDb"]>;
    let gateway: Gateway;
    /** The beginning of the current hour, minus three: all of that is over. */
    const T = Math.floor(Date.now() / HOUR) * HOUR - 3 * HOUR;

    beforeAll(async () => {
      vi.resetModules();
      mysql = await createTestDatabase(`events_${kind}`);
      if (kind === "timescale") timescale = await createTimescaleDatabase("events");
      process.env.TELEMETRY_STORE = kind;
      if (timescale) process.env.TIMESCALE_URL = timescale.url;
      store = (await import("../api/telemetry/store")).getTelemetryStore();
      states = await import("../api/events/states");
      ({ upkeep } = await import("../api/telemetry/upkeep"));
      db = (await import("../api/queries/connection")).getDb();
      await addProfile(db, "M", profile);
      gateway = await addGateway(db, "json");
      // From here on the quarters are summarised one after the other.
      await store.saveProgress({ from: null, to: T });
    });
    afterAll(async () => {
      await store.close();
      await timescale?.drop();
      await mysql.drop();
      delete process.env.TIMESCALE_URL;
      delete process.env.TELEMETRY_STORE;
    });

    /** As the writer does it: what a batch changes is put down right after it. */
    async function arrive(rows: Array<[meterId: number, at: number, values: Record<string, number>]>): Promise<void> {
      const batch: TelemetryRow[] = rows.map(([meterId, at, values]) => ({ meterId, ts: new Date(at), values, states: ["statusCode", "doors"] }));
      await states.noteChanges(await store.writeBatch(batch));
    }
    /** [seconds after `from`, which, was → value] */
    const put = async (meter: Meter, from = T) =>
      (await db.select().from(stateChanges).where(eq(stateChanges.meterId, meter.id)).orderBy(asc(stateChanges.at), asc(stateChanges.id))).map((r) =>
        [(Math.floor(r.at.getTime() / SEC) * SEC - from) / SEC, r.metric, `${r.was}→${r.value}`, ...(r.tooMany ? ["too many"] : [])].join(" "),
      );
    const device = async () => {
      const meter = await addMeter(db, gateway, "M");
      (await import("../api/ingest/fleet")).fleetChanged();
      return meter;
    };

    it("knows a change as soon as it arrives, and puts it down once", async () => {
      const a = await device();
      const now = Date.now() - 10 * SEC;
      await arrive([[a.id, now, { statusCode: 1, activePowerKw: 5 }]]);
      await arrive([[a.id, now + SEC, { statusCode: 1, activePowerKw: 6 }]]); // the power is no state
      expect(await put(a, now)).toEqual([]);
      // Two in one batch, and a bit that the profile knows nothing about.
      await arrive([
        [a.id, now + 2 * SEC, { statusCode: 2, doors: 0 }],
        [a.id, now + 3 * SEC, { statusCode: 9, doors: 0b100 }],
        [a.id, now + 4 * SEC, { statusCode: 9, doors: 0b1101 }],
      ]);
      // Something old changes nothing of how things are.
      await arrive([[a.id, now - MIN, { statusCode: 2 }]]);
      const whole = Math.floor(now / SEC) * SEC;
      expect(await put(a, whole)).toEqual(["2 statusCode 1→2", "3 statusCode 2→9", "4 doors 4→13"]);
    });

    it("puts right what came out of order, late, or was not put down at all", async () => {
      const a = await device();
      const b = await device();
      await arrive([
        [a.id, T + 10 * SEC, { statusCode: 1 }],
        [a.id, T + 30 * SEC, { statusCode: 2 }],
        [a.id, T + 50 * SEC, { statusCode: 1 }],
      ]);
      // These were under way for longer: there was more in between.
      await arrive([
        [a.id, T + 20 * SEC, { statusCode: 9 }],
        [a.id, T + 40 * SEC, { statusCode: 2 }],
      ]);
      expect(await put(a)).toEqual(["30 statusCode 1→2", "50 statusCode 2→1"]);
      // Another device of which nothing was put down: the process had stopped.
      await store.writeBatch([
        { meterId: b.id, ts: new Date(T + 5 * SEC), values: { statusCode: 1 } },
        { meterId: b.id, ts: new Date(T + 20 * MIN), values: { statusCode: 2 } },
      ]);

      await upkeep(T + QUARTER + 3 * MIN);
      expect(await put(a)).toEqual(["20 statusCode 1→9", "30 statusCode 9→2", "50 statusCode 2→1"]);
      expect(await put(b)).toEqual([]); // the second quarter is not over yet
      await upkeep(T + 2 * QUARTER + 3 * MIN);
      expect(await put(b)).toEqual(["1200 statusCode 1→2"]); // what was before is in the quarter before

      // And an hour later a gateway sends what it had kept: the quarter is
      // looked at again, and the change after it.
      await arrive([[b.id, T + 14 * MIN, { statusCode: 9 }]]);
      await upkeep(T + 2 * QUARTER + 4 * MIN);
      expect(await put(b)).toEqual(["840 statusCode 1→9", "1200 statusCode 9→2"]);
      // Once more changes nothing.
      const rows = () => db.select().from(stateChanges).orderBy(asc(stateChanges.id));
      const before = await rows();
      await arrive([[b.id, T + 13 * MIN, { activePowerKw: 3 }]]);
      await upkeep(T + 2 * QUARTER + 5 * MIN);
      expect(await rows()).toEqual(before);
    });

    it("looks again at the first value after what came late, however long after it that was", async () => {
      const a = await device();
      const c = await device();
      await arrive([
        [a.id, T + 50 * MIN, { statusCode: 1 }],
        [a.id, T + 70 * MIN, { statusCode: 2 }],
        [c.id, T + 50 * MIN, { statusCode: 1 }],
        [c.id, T + 70 * MIN, { statusCode: 2 }],
      ]);
      await upkeep(T + 2 * HOUR + 3 * MIN);
      expect(await put(a)).toEqual(["4200 statusCode 1→2"]);
      // In the hour before that: what was 1 → 2 is 9 → 2 now, and there was none.
      await arrive([
        [a.id, T + 55 * MIN, { statusCode: 9 }],
        [c.id, T + 55 * MIN, { statusCode: 2 }],
      ]);
      await upkeep(T + 2 * HOUR + 4 * MIN);
      expect(await put(a)).toEqual(["3300 statusCode 1→9", "4200 statusCode 9→2"]);
      expect(await put(c)).toEqual(["3300 statusCode 1→2"]);
    });

    it("keeps what the samples can no longer say", async () => {
      const a = await device();
      const row = { meterId: a.id, metric: "statusCode", at: new Date(T + 3 * MIN), was: 1, value: 2 };
      await db.insert(stateChanges).values(row); // its samples have been deleted
      await arrive([[a.id, T + 4 * MIN, { statusCode: 2 }]]);
      await arrive([[a.id, T + 5 * MIN, { statusCode: 9 }]]);
      await upkeep(T + 2 * HOUR + 5 * MIN);
      expect(await put(a)).toEqual(["180 statusCode 1→2", "300 statusCode 2→9"]);
    });

    it("stops at a thousand a day of one state, and says so", async () => {
      const a = await device();
      // Within one day of UTC, whenever this runs.
      const from = Math.floor(Date.now() / DAY) * DAY - DAY + HOUR;
      await states.noteChanges(Array.from({ length: states.MOST_A_DAY + 5 }, (_, i) => ({ meterId: a.id, metric: "statusCode", at: from + i * SEC, was: 1 + (i % 2), value: 2 - (i % 2) })));
      await states.noteChanges([
        { meterId: a.id, metric: "statusCode", at: from + 2 * HOUR, was: 1, value: 2 },
        { meterId: a.id, metric: "doors", at: from + 2 * HOUR, was: 0, value: 1 },
        { meterId: a.id, metric: "statusCode", at: from + DAY, was: 1, value: 2 },
      ]);
      const rows = await put(a, from);
      expect(rows).toHaveLength(states.MOST_A_DAY + 2);
      expect(rows.filter((r) => r.endsWith("too many"))).toEqual([`${states.MOST_A_DAY - 1} statusCode 2→1 too many`]);
      expect(rows.slice(-2)).toEqual([`${(2 * HOUR) / SEC} doors 0→1`, `${DAY / SEC} statusCode 1→2`]);
    });
  });
}

describe.skipIf(!MYSQL_TEST_URL)("the list of what has happened", () => {
  let mysql: Awaited<ReturnType<typeof createTestDatabase>>;
  let db: ReturnType<(typeof import("../api/queries/connection"))["getDb"]>;
  let [a, b] = [0, 0]; // two organisations
  let boss: User;
  let viewer: User;
  let stranger: User;
  let platform: User;
  let hall: { site: number; gateway: Gateway; inverter: Meter; battery: Meter };
  let theirs: { site: number; gateway: Gateway; inverter: Meter };
  const T = Date.parse("2026-12-20T10:00:00.000Z");

  beforeAll(async () => {
    vi.resetModules();
    mysql = await createTestDatabase("events_list");
    db = (await import("../api/queries/connection")).getDb();
    [a, b] = [await addOrg(db, "A"), await addOrg(db, "B")];
    boss = await addUser(db, a, "admin", { name: "Ана" });
    viewer = await addUser(db, a, "viewer");
    stranger = await addUser(db, b, "viewer");
    platform = await addUser(db, a, "admin", { isSuperadmin: true });
    await addProfile(db, "M", { ...profile, controllable: { activePowerKw: { address: 9, min: -50, max: 50, unit: "kW" }, fanLevel: { address: 10, min: 0, max: 3, unit: "" } } as never });
    const site = await addSite(db, "Europe/Skopje", a);
    const gateway = await addGateway(db, "json", site, a);
    hall = { site, gateway, inverter: await addMeter(db, gateway, "M", { name: "Инвертер" }), battery: await addMeter(db, gateway, "M", { name: "Батерија" }) };
    const other = await addSite(db, "UTC", b);
    const g = await addGateway(db, "json", other, b);
    theirs = { site: other, gateway: g, inverter: await addMeter(db, g, "M", { name: "Theirs" }) };
  });
  afterAll(async () => mysql.drop());
  beforeEach(async () => {
    for (const table of [stateChanges, alarms, commands, alarmNotifications]) await db.delete(table);
  });

  const at = (ms: number) => new Date(T + ms);
  const state = (meter: Meter, ms: number, was: number, value: number, over = {}) =>
    db.insert(stateChanges).values({ meterId: meter.id, metric: "statusCode", at: at(ms), was, value, ...over });
  const alarm = async (over: Partial<typeof alarms.$inferInsert>) =>
    (await db.insert(alarms).values({ metric: "x", value: 1, severity: "warning", message: "Something", ...over }).$returningId())[0].id;
  const command = (meter: Meter, ms: number, over: Partial<InsertCommand> = {}) =>
    db.insert(commands).values({
      gatewayId: meter.gatewayId, meterId: meter.id, orgId: meter.orgId, kind: "control", payloadHex: "-", topic: "control:M", status: "ok", createdAt: at(ms),
      controlKey: "activePowerKw", controlValue: 5, userId: boss.id, ...over,
    });
  type Asked = Parameters<Awaited<ReturnType<typeof as>>["events"]["list"]>[0];
  const list = async (user: User, asked: Asked = {}) => (await as(user)).events.list(asked);
  /** When, where and what, as it is read in English. */
  const said = (events: PlantEvent[]) => events.map((e) => `${e.at.getTime() - T} ${e.device?.name ?? e.gateway?.name ?? "-"}: ${eventText(e, "en")}`);

  it("says what it was, in words, and who did it", async () => {
    await state(hall.inverter, 1_001, 1, 9);
    await state(hall.inverter, 1_002, 9, 77, { tooMany: true });
    await state(hall.battery, 1_003, 0b0001, 0b1100, { metric: "doors" });
    await state(hall.battery, 1_004, 0b1001, 0b0001, { metric: "doors" });
    await state(hall.battery, 1_005, 0, 0b0001, { metric: "doors" });
    await state(hall.battery, 1_006, 3, 4, { metric: "gone" }); // its profile does not have it any more
    await alarm({ meterId: hall.inverter.id, message: "The device reports: Fault (code 9)", severity: "critical", status: "resolved", triggeredAt: at(2_001), acknowledgedAt: at(2_002), acknowledgedBy: boss.id, resolvedAt: at(2_003) });
    await alarm({ gatewayId: hall.gateway.id, message: "Gateway X (1) stopped reporting", status: "resolved", suppressedReason: "Planned work: Roof", triggeredAt: at(2_004), resolvedAt: at(2_005), resolvedBy: boss.id });
    await command(hall.battery, 3_001, { result: "5 kW: register 9 = 5, verified by read-back" });
    await command(hall.battery, 3_002, { controlKey: "fanLevel", controlValue: 2, status: "failed", result: "no answer" });
    await command(hall.battery, 3_003, { userId: null, automatic: true, origin: "peak:7", controlValue: -12.5 });
    await command(hall.battery, 3_004, { kind: "stop", controlKey: null, controlValue: null, reason: "Smoke" });
    await command(hall.battery, 3_005, { kind: "release", controlKey: null, controlValue: null });
    await command(hall.battery, 3_007, { controlValue: 99, status: "failed", result: "rejected: value 99 out of range for 'activePowerKw' [-50..50]" });
    await command(hall.battery, 3_006, { kind: "readNow", controlKey: null, controlValue: null }); // no event: nothing was changed

    const { events, next } = await list(viewer);
    expect(next).toBeNull();
    expect(events[0].what).toMatchObject({ status: "refused", detail: "value 99 out of range for 'activePowerKw' [-50..50]" });
    expect(events.splice(0, 1).map((e) => eventText(e, "mk"))).toEqual(["Активна моќност: 99 kW"]);
    expect(events.map((e) => [e.at.getTime() - T, e.kind, e.what.type, eventText(e, "en"), e.by])).toEqual([
      [3_005, "command", "release", "Emergency stop released", "Ана"],
      [3_004, "command", "stop", "Emergency stop: Smoke", "Ана"],
      [3_003, "automatic", "command", "Active power: -12.5 kW", null],
      [3_002, "command", "command", "fanLevel: 2", "Ана"],
      [3_001, "command", "command", "Active power: 5 kW", "Ана"],
      [2_005, "alarm", "closed", "Gateway X (1) stopped reporting", "Ана"],
      [2_004, "alarm", "raised", "Gateway X (1) stopped reporting", null],
      [2_003, "alarm", "over", "The device reports: Fault (code 9)", null],
      [2_002, "alarm", "acknowledged", "The device reports: Fault (code 9)", "Ана"],
      [2_001, "alarm", "raised", "The device reports: Fault (code 9)", null],
      [1_006, "state", "state", "gone: 4 (before: 3)", null],
      [1_005, "state", "state", "Cabinet: Door open", null],
      [1_004, "state", "state", "Cabinet, no longer: Insulation fault", null],
      [1_003, "state", "state", "Cabinet: Insulation fault; no longer: Door open", null],
      [1_002, "state", "state", "State: 77 (before: Fault)", null],
      [1_001, "state", "state", "State: Fault (before: Standby)", null],
    ]);
    const mk = (i: number) => eventText(events[i], "mk");
    expect([mk(0), mk(1), mk(2), mk(7), mk(12), mk(13), mk(15)]).toEqual([
      "Итното запирање е отпуштено",
      "Итно запирање: Smoke",
      "Активна моќност: -12,5 kW",
      "Уредот јавува: Дефект (код 9)",
      "Cabinet, престана: Insulation fault",
      "Cabinet: Insulation fault; престана: Отворена врата",
      "Состојба: Дефект (пред тоа: Во подготвеност)",
    ]);
    expect(events[2].what).toEqual({ type: "command", key: "activePowerKw", name: "Active power", value: -12.5, unit: "kW", source: "peak", status: "ok", detail: null });
    expect(events[3].what).toMatchObject({ status: "failed", detail: "no answer", source: null });
    expect(events[6].what).toMatchObject({ severity: "warning", suppressed: "Planned work: Roof" });
    expect(events[5].what).toMatchObject({ suppressed: null });
    expect(events[14].what).toMatchObject({ tooMany: true, come: [{ code: 77, text: null }] });
    expect(events[15].what).toMatchObject({ come: [{ code: 9, text: "Fault", level: "critical" }] });
    expect(events[15]).toMatchObject({
      device: { id: hall.inverter.id, name: "Инвертер" },
      gateway: { id: hall.gateway.id },
      site: { id: hall.site, name: "Plant", timezone: "Europe/Skopje" },
      organization: { id: a, name: "A" },
    });
    expect(events[6]).toMatchObject({ device: null, gateway: { id: hall.gateway.id }, site: { id: hall.site }, organization: { id: a } });
  });

  it("has one order, and its pages miss nothing and repeat nothing", async () => {
    // All within three milliseconds, several of each kind in the same one.
    for (const ms of [0, 1, 2]) {
      await state(hall.inverter, ms, 1, 2);
      await state(hall.battery, ms, 2, 1);
      await alarm({ meterId: hall.inverter.id, message: `First ${ms}`, triggeredAt: at(ms), acknowledgedAt: at(ms), resolvedAt: at(ms), status: "resolved" });
      await alarm({ gatewayId: hall.gateway.id, message: `Second ${ms}`, triggeredAt: at(ms), resolvedAt: at(2), status: "resolved" });
      await command(hall.battery, ms);
      await command(hall.battery, ms, { automatic: true, userId: null, origin: "plan:x" });
      await command(hall.battery, ms);
    }
    const all = (await list(viewer)).events;
    expect(all).toHaveLength(3 * 10);
    expect(new Set(all.map((e) => e.id)).size).toBe(all.length);
    expect(all.map((e) => e.at.getTime())).toEqual(all.map((e) => e.at.getTime()).sort((x, y) => y - x));
    // In one moment: the state, then the alarm about it, then what was done.
    const order = ["state", "raised", "acknowledged", "over", "command"];
    const ranks = all.filter((e) => e.at.getTime() === T).map((e) => order.indexOf(e.what.type));
    expect(ranks).toEqual([...ranks].sort((x, y) => y - x));

    for (const limit of [1, 2, 3, 7, 29, 30]) {
      const pages: PlantEvent[] = [];
      let cursor: string | undefined;
      do {
        const page = await list(viewer, { limit, cursor });
        expect(page.events.length).toBe(Math.min(limit, all.length - pages.length));
        pages.push(...page.events);
        cursor = page.next ?? undefined;
        // What happens meanwhile is not on the pages that follow.
        if (limit === 7) await state(hall.inverter, 100 + pages.length, 1, 2);
      } while (cursor);
      expect(pages.map((e) => e.id)).toEqual(all.map((e) => e.id));
      if (limit === 7) await db.delete(stateChanges).where(gte(stateChanges.at, at(100)));
    }
  });

  it("can be asked for some kinds, one site, one device, some time", async () => {
    const roof = await addSite(db, "UTC", a);
    const gateway = await addGateway(db, "json", roof, a);
    const meter = await addMeter(db, gateway, "M", { name: "Кров", siteId: null }); // where its gateway is
    const placed = await addMeter(db, hall.gateway, "M", { name: "Преместен", siteId: roof });
    (await import("../api/ingest/fleet")).fleetChanged();
    await state(meter, 1, 1, 2);
    await state(placed, 2, 1, 2);
    await state(hall.inverter, 3, 1, 2);
    await alarm({ gatewayId: gateway.id, message: "Roof away", triggeredAt: at(4) });
    await alarm({ gatewayId: hall.gateway.id, message: "Hall away", triggeredAt: at(5) });
    await alarm({ meterId: hall.inverter.id, message: "Too hot", triggeredAt: at(6) });
    await alarm({ message: "Platform: the disk is full", triggeredAt: at(7) });
    await command(placed, 8);
    await command(hall.inverter, 9, { automatic: true, userId: null });

    expect(said((await list(viewer, { siteId: roof })).events)).toEqual([
      "8 Преместен: Active power: 5 kW",
      `4 ${gateway.name}: Roof away`,
      "2 Преместен: State: Running (before: Standby)",
      "1 Кров: State: Running (before: Standby)",
    ]);
    expect(said((await list(viewer, { meterId: hall.inverter.id })).events)).toEqual([
      "9 Инвертер: Active power: 5 kW",
      "6 Инвертер: Too hot",
      `5 ${hall.gateway.name}: Hall away`, // and with it the device
      "3 Инвертер: State: Running (before: Standby)",
    ]);
    const kinds = async (...k: Array<(typeof EVENT_KINDS)[number]>) => (await list(viewer, { kinds: k })).events.map((e) => e.at.getTime() - T);
    expect(await kinds("state")).toEqual([3, 2, 1]);
    expect(await kinds("alarm")).toEqual([6, 5, 4]);
    expect(await kinds("command")).toEqual([8]);
    expect(await kinds("automatic")).toEqual([9]);
    expect(await kinds("state", "automatic")).toEqual([9, 3, 2, 1]);
    // The platform's own alarm is for those who look after the platform.
    expect((await list(platform, { kinds: ["alarm"] })).events.map((e) => [e.at.getTime() - T, e.device, e.gateway?.name])).toContainEqual([7, null, undefined]);
    // From here on, and before there.
    expect((await list(viewer, { from: at(3), to: at(6) })).events.map((e) => e.at.getTime() - T)).toEqual([5, 4, 3]);
    await expect(list(viewer, { cursor: "yesterday" })).rejects.toThrow();
  });

  it("is that of the own organisation, also after the device has been deleted", async () => {
    await state(theirs.inverter, 1, 1, 2);
    await alarm({ meterId: theirs.inverter.id, triggeredAt: at(2) });
    await alarm({ gatewayId: theirs.gateway.id, triggeredAt: at(3) });
    await command(theirs.inverter, 4, { userId: null });
    await state(hall.inverter, 5, 1, 2);
    const old = await addMeter(db, hall.gateway, "M", { name: "Стар" });
    await command(old, 6);
    await db.delete(meters).where(eq(meters.id, old.id));

    const mine = (await list(viewer)).events;
    expect(mine.map((e) => e.at.getTime() - T)).toEqual([6, 5]);
    expect(mine[0]).toMatchObject({ device: { id: old.id, name: null }, gateway: { name: hall.gateway.name }, organization: { id: a, name: "A" }, by: "Ана" });
    expect((await list(stranger)).events.map((e) => e.at.getTime() - T)).toEqual([4, 3, 2, 1]);
    expect((await list(platform)).events.map((e) => [e.at.getTime() - T, e.organization?.name])).toEqual([[6, "A"], [5, "A"], [4, "B"], [3, "B"], [2, "B"], [1, "B"]]);

    await expect(list(viewer, { meterId: theirs.inverter.id })).rejects.toMatchObject({ code: "NOT_FOUND" });
    await expect(list(viewer, { siteId: theirs.site })).rejects.toMatchObject({ code: "NOT_FOUND" });
    await expect((await as(null)).events.list({})).rejects.toMatchObject({ code: "UNAUTHORIZED" });
    // A device of somebody else that stands at this site by mistake.
    await db.update(sites).set({ orgId: a }).where(eq(sites.id, theirs.site));
    expect((await list(viewer, { siteId: theirs.site })).events).toEqual([]);
    await db.update(sites).set({ orgId: b }).where(eq(sites.id, theirs.site));
  });

  it("does not name what is no gateway: devices that are asked directly hang off a row of their own", async () => {
    const direct = await addGateway(db, "tcp", hall.site, a);
    const meter = await addMeter(db, direct, "M", { name: "Direct" });
    (await import("../api/ingest/fleet")).fleetChanged();
    await state(meter, 1, 1, 2);
    await command(meter, 2);
    await alarm({ meterId: meter.id, gatewayId: direct.id, triggeredAt: at(3) });
    const old = await addMeter(db, direct, "M");
    await command(old, 4);
    await db.delete(meters).where(eq(meters.id, old.id));
    expect((await list(viewer)).events.map((e) => [e.device?.name, e.gateway, e.site?.name ?? null])).toEqual([[null, null, null], ["Direct", null, "Plant"], ["Direct", null, "Plant"], ["Direct", null, "Plant"]]);
  });

  it("is open to other systems", async () => {
    const { restV1 } = await import("../api/rest/v1");
    const app = new Hono().route("/api/v1", restV1);
    const key = await addApiKey(db, a, ["read"]);
    const get = async (query = "", raw = key) => {
      const res = await app.request(`/api/v1/events${query}`, { headers: { authorization: `Bearer ${raw}` } });
      return { status: res.status, body: (await res.json()) as { error?: string; events: Array<Record<string, unknown>>; nextCursor: string | null } };
    };
    await state(theirs.inverter, 1, 1, 2);
    for (const ms of [2, 3, 4]) await state(hall.inverter, ms, 1, 9);
    await command(hall.battery, 5);

    const first = await get("?limit=3");
    expect(first.body.events.map((e) => [e.at, e.kind, e.text])).toEqual([
      ["2026-12-20T10:00:00.005Z", "command", "Active power: 5 kW"],
      ["2026-12-20T10:00:00.004Z", "state", "State: Fault (before: Standby)"],
      ["2026-12-20T10:00:00.003Z", "state", "State: Fault (before: Standby)"],
    ]);
    expect(first.body.events[1]).toMatchObject({ device: { id: hall.inverter.id }, what: { type: "state", metric: "statusCode", was: 1, value: 9 } });
    const second = await get(`?limit=3&cursor=${first.body.nextCursor}`);
    expect([second.body.events.length, second.body.nextCursor]).toEqual([1, null]);
    expect((await get("?kinds=command,automatic")).body.events).toHaveLength(1);
    expect((await get(`?device=${hall.inverter.id}&from=2026-12-20T10:00:00.003Z&to=2026-12-20T10:00:00.004Z`)).body.events).toHaveLength(1);
    expect((await get(`?site=${hall.site}`)).body.events).toHaveLength(4);
    for (const wrong of ["?kinds=rumours", "?from=yesterday", "?limit=0", "?limit=x", "?cursor=1_2"]) expect((await get(wrong)).status, wrong).toBe(400);
    for (const foreign of [`?device=${theirs.inverter.id}`, `?site=${theirs.site}`, "?device=x"]) expect((await get(foreign)).status, foreign).toBe(404);
    expect((await get("", await addApiKey(db, a, ["control"]))).status).toBe(403);
  });

  it("is kept for as long as it was said, and what is still needed for longer", async () => {
    const { expire } = await import("../api/events/expire");
    const now = Date.now();
    const ago = (days: number) => new Date(now - days * DAY);
    const old = { createdAt: ago(1096) };
    await db.insert(stateChanges).values([ago(1096), ago(1094)].map((when) => ({ meterId: hall.inverter.id, metric: "statusCode", at: when, was: 1, value: 2 })));
    const ended = await alarm({ meterId: hall.inverter.id, status: "resolved", triggeredAt: ago(1200), resolvedAt: ago(1096) });
    const open = await alarm({ meterId: hall.inverter.id, status: "active", triggeredAt: ago(1200) });
    const lately = await alarm({ meterId: hall.inverter.id, status: "resolved", triggeredAt: ago(1200), resolvedAt: ago(3) });
    await db.insert(alarmNotifications).values([ended, open].map((alarmId) => ({ alarmId, channelId: 1, status: "sent" as const })));
    await command(hall.battery, 0, { ...old, controlValue: 1 });
    await command(hall.battery, 0, { ...old, controlValue: 2 }); // the last one of this setpoint
    await command(hall.battery, 0, { ...old, controlKey: "fanLevel", controlValue: 3 });
    await command(hall.battery, 0, { createdAt: ago(1), controlKey: "fanLevel", controlValue: 1 });
    await command(hall.battery, 0, { ...old, kind: "readNow", controlKey: null, controlValue: null });
    await db.insert(auditLog).values([ago(1096), ago(1094)].map((createdAt) => ({ procedure: "x.y", createdAt })));
    const plan = { meterId: hall.battery.id, orgId: a, source: "x", setpoints: [] };
    await db.insert(emsPlans).values([
      { ...plan, validFrom: ago(32), validTo: ago(31), createdAt: ago(32) },
      { ...plan, validFrom: ago(32), validTo: ago(-1), createdAt: ago(32) }, // is still in force
      { ...plan, validFrom: ago(2), validTo: ago(1), createdAt: ago(2) },
    ]);
    const sent = { subscriptionId: 1, event: "alarm.raised", payload: "{}" };
    await db.insert(webhookDeliveries).values([
      { ...sent, status: "delivered", nextAttemptAt: ago(31) } as never,
      { ...sent, status: "pending", nextAttemptAt: ago(31) } as never,
      { ...sent, status: "dead", nextAttemptAt: ago(29) } as never,
    ]);

    expect(await expire(now, 1095)).toEqual({
      "changes of states": 1, alarms: 1, commands: 3, "entries of the audit log": 1, "events sent to other systems": 1, plans: 1,
    });
    expect((await db.select({ id: alarms.id }).from(alarms)).map((r) => r.id).sort()).toEqual([open, lately].sort());
    expect((await db.select().from(alarmNotifications)).map((n) => n.alarmId)).toEqual([open]);
    expect((await db.select().from(commands)).map((c) => [c.controlKey, c.controlValue])).toEqual([["activePowerKw", 2], ["fanLevel", 1]]);
    expect(await expire(now, 1095)).toEqual({});
  });
});
