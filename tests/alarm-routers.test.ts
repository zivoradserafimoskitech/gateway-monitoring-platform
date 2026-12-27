// Alarms and everything about being told of them, as each organisation sees it
// and may change it.
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { asc, eq } from "drizzle-orm";
import {
  alarmBreachState,
  alarmNotifications,
  alarmRules,
  alarms,
  alarmSuppressions,
  auditLog,
  maintenanceWindows,
  notificationChannels,
  onCallShifts,
  webhookDeliveries,
  webhookSubscriptions,
} from "@db/schema";
import type { Meter, User } from "@db/schema";
import { WEBHOOK_EVENTS } from "@contracts/webhook-events";
import { createTestDatabase, MYSQL_TEST_URL } from "./helpers/database";
import { addGateway, addMeter, addSite } from "./helpers/plant";
import { Receiver } from "./helpers/receiver";
import { addOrg, addUser, as } from "./helpers/tenants";

const HOUR = 3_600_000;
const TOKEN = "123456789:AAHdqTcvCH1vGWJxfSeofSAs0K5PALDsaw";

describe.skipIf(!MYSQL_TEST_URL)("alarms of several organisations", () => {
  let db: ReturnType<(typeof import("../api/queries/connection"))["getDb"]>;
  let drop: () => Promise<void>;
  let system: typeof import("../api/alarms/system");
  let watch: (typeof import("../api/alarms/rules"))["ruleWatch"];
  let quiet: typeof import("../api/alarms/quiet");
  let receiver: Receiver;
  let boss: User;

  interface Side {
    org: number;
    site: number;
    meter: Meter;
    viewer: User;
    operator: User;
    engineer: User;
  }
  let a: Side;
  let b: Side;

  beforeAll(async () => {
    ({ drop } = await createTestDatabase("alarms"));
    db = (await import("../api/queries/connection")).getDb();
    system = await import("../api/alarms/system");
    ({ ruleWatch: watch } = await import("../api/alarms/rules"));
    quiet = await import("../api/alarms/quiet");
    vi.spyOn((await import("../api/alarms/deliver")).messages, "soon").mockImplementation(() => undefined);
    vi.spyOn((await import("../api/webhooks/dispatch")).webhooks, "soon").mockImplementation(() => undefined);
    receiver = await Receiver.listen();
    const side = async (name: string): Promise<Side> => {
      const org = await addOrg(db, name);
      const site = await addSite(db, "UTC", org);
      return {
        org,
        site,
        meter: await addMeter(db, await addGateway(db, "json", site, org), "PEM3000", { name: `Meter of ${name}` }),
        viewer: await addUser(db, org, "viewer"),
        operator: await addUser(db, org, "operator"),
        engineer: await addUser(db, org, "engineer"),
      };
    };
    a = await side("Sun Ltd");
    b = await side("Wind Ltd");
    boss = await addUser(db, await addOrg(db, "Platform"), "admin", { isSuperadmin: true });
  });
  afterAll(async () => {
    vi.restoreAllMocks();
    await receiver.close();
    await drop();
  });
  beforeEach(async () => {
    for (const table of [
      alarms, alarmRules, alarmBreachState, alarmNotifications, notificationChannels, onCallShifts, alarmSuppressions,
      maintenanceWindows, webhookDeliveries, webhookSubscriptions, auditLog,
    ]) {
      await db.delete(table);
    }
    watch.forgetRules();
    quiet.forgetMaintenance();
    receiver.reset();
  });
  afterEach(() => vi.unstubAllEnvs());

  const raise = async (side: Side | null, metric = "voltageL1"): Promise<number> => {
    await system.openAlarm({ ...(side ? { meterId: side.meter.id } : {}), metric, message: `${metric} is wrong` });
    return (await db.select({ id: alarms.id }).from(alarms).orderBy(asc(alarms.id))).at(-1)!.id;
  };
  const alarmRow = async (id: number) => (await db.select().from(alarms).where(eq(alarms.id, id)))[0];
  const hour = () => ({ startsAt: new Date(Date.now() - 60_000), endsAt: new Date(Date.now() + HOUR) });
  const forbidden = { code: "FORBIDDEN" };

  describe("alarms", () => {
    it("are seen by their own organisation, and those of the platform by nobody but it", async () => {
      const [ofA, ofB, ofPlatform] = [await raise(a), await raise(b), await raise(null)];
      const seen = async (user: User) => {
        const caller = await as(user);
        return { ids: (await caller.alarms.list()).map((r) => r.id).sort(), counts: await caller.alarms.counts() };
      };
      expect(await seen(a.viewer)).toEqual({ ids: [ofA], counts: { active: 1, acknowledged: 0, resolved: 0 } });
      expect(await seen(b.viewer)).toEqual({ ids: [ofB], counts: { active: 1, acknowledged: 0, resolved: 0 } });
      expect(await seen(boss)).toEqual({ ids: [ofA, ofB, ofPlatform], counts: { active: 3, acknowledged: 0, resolved: 0 } });
      expect(await (await as(a.viewer)).alarms.list({ status: "active" })).toMatchObject([
        { meterName: "Meter of Sun Ltd", siteName: "Plant", orgName: "Sun Ltd", acknowledgedByName: null },
      ]);
    });

    it("are acknowledged and closed by an operator, who is named, and other systems hear of it", async () => {
      await db.insert(webhookSubscriptions).values({ name: "erp", url: "https://erp.example", events: [...WEBHOOK_EVENTS], secret: "s", orgId: a.org });
      const id = await raise(a);
      const own = await as(a.operator);
      await expect((await as(a.viewer)).alarms.acknowledge({ id })).rejects.toMatchObject(forbidden);
      await expect((await as(b.operator)).alarms.acknowledge({ id })).rejects.toMatchObject(forbidden);
      await expect((await as(b.operator)).alarms.resolve({ id })).rejects.toMatchObject(forbidden);
      expect(await alarmRow(id)).toMatchObject({ status: "active" });

      await own.alarms.acknowledge({ id });
      await own.alarms.acknowledge({ id }); // a second click
      expect(await alarmRow(id)).toMatchObject({ status: "acknowledged", acknowledgedBy: a.operator.id });
      await (await as(boss)).alarms.resolve({ id });
      expect(await alarmRow(id)).toMatchObject({ status: "resolved", acknowledgedBy: a.operator.id, resolvedBy: boss.id });
      for (const act of [own.alarms.acknowledge, own.alarms.resolve]) await expect(act({ id })).rejects.toMatchObject({ code: "CONFLICT" });
      await expect(own.alarms.resolve({ id: id + 1000 })).rejects.toMatchObject({ code: "NOT_FOUND" });
      expect(await own.alarms.list()).toMatchObject([{ acknowledgedByName: a.operator.name, resolvedByName: boss.name }]);

      const events = (await db.select().from(webhookDeliveries).orderBy(asc(webhookDeliveries.id))).map((d) => [d.event, (d.payload as { data: Record<string, unknown> }).data]);
      expect(events).toMatchObject([
        ["alarm.raised", { alarmId: id, status: "active", siteId: a.site }],
        ["alarm.acknowledged", { alarmId: id, status: "acknowledged", acknowledgedAt: expect.any(String) }],
        ["alarm.resolved", { alarmId: id, status: "resolved", resolvedBy: "person" }],
      ]);
      // In the record of the organisation, also what the platform's people did.
      const done = await db.select().from(auditLog).where(eq(auditLog.procedure, "alarms.resolve")).orderBy(asc(auditLog.id));
      expect(done[1]).toMatchObject({ userId: boss.id, orgId: a.org });
    });
  });

  describe("rules", () => {
    const RULE = { name: "Overvoltage", metric: "voltageL1", operator: "gt" as const, threshold: 253, severity: "warning" as const, durationSec: 60 };

    it("belong to who makes them, or to the organisation of the device they are about", async () => {
      const [own, other, su] = [await as(a.engineer), await as(b.engineer), await as(boss)];
      await expect((await as(a.operator)).alarms.createRule(RULE)).rejects.toMatchObject(forbidden);
      const { id } = await own.alarms.createRule(RULE);
      await expect(own.alarms.createRule({ ...RULE, meterId: b.meter.id })).rejects.toMatchObject(forbidden);
      await expect(own.alarms.createRule({ ...RULE, orgId: b.org })).rejects.toMatchObject(forbidden);
      await expect(own.alarms.createRule({ ...RULE, orgId: null })).rejects.toMatchObject(forbidden);
      await expect(su.alarms.createRule(RULE)).rejects.toMatchObject({ code: "BAD_REQUEST" }); // for whom?
      await su.alarms.createRule({ ...RULE, name: "Everybody's", orgId: null });
      await su.alarms.createRule({ ...RULE, name: "For Wind", orgId: b.org });
      await su.alarms.createRule({ ...RULE, name: "One meter", meterId: a.meter.id });

      const list = async (c: typeof own) => (await c.alarms.listRules()).map((r) => [r.name, r.orgName, r.everybody, r.mayChange]).reverse();
      expect(await list(own)).toEqual([
        ["Overvoltage", "Sun Ltd", false, true],
        ["Everybody's", null, true, false],
        ["One meter", "Sun Ltd", false, true],
      ]);
      expect(await list(other)).toEqual([
        ["Everybody's", null, true, false],
        ["For Wind", "Wind Ltd", false, true],
      ]);
      expect(await list(su)).toHaveLength(4);

      for (const act of [
        () => other.alarms.updateRule({ id, ...RULE }),
        () => other.alarms.toggleRule({ id, enabled: false }),
        () => other.alarms.deleteRule({ id }),
      ]) {
        await expect(act()).rejects.toMatchObject(forbidden);
      }
      const shared = (await su.alarms.listRules()).find((r) => r.everybody)!.id;
      await expect(own.alarms.toggleRule({ id: shared, enabled: false })).rejects.toThrow("applies to every organization");
      await su.alarms.toggleRule({ id: shared, enabled: false });
      expect((await db.select().from(alarmRules).where(eq(alarmRules.id, id)))[0]).toMatchObject({ enabled: true, threshold: 253 });
    });

    it("are changed in place, and close what they raised when they are switched off, deleted or ask something else", async () => {
      const own = await as(a.engineer);
      const { id } = await own.alarms.createRule({ ...RULE, durationSec: 0 });
      const measure = (voltageL1: number) => watch.check(a.meter, { voltageL1 });
      const open = async () => (await own.alarms.list()).filter((r) => r.status !== "resolved").map((r) => r.message);
      await measure(255);
      expect(await open()).toEqual(["Overvoltage: Voltage L1 is 255 V, above 253 V"]);

      await own.alarms.updateRule({ ...RULE, id, durationSec: 0, name: "Too high", threshold: 260 });
      await measure(255); // no longer beyond the limit
      expect(await open()).toEqual([]);
      await measure(261);
      expect(await open()).toEqual(["Too high: Voltage L1 is 261 V, above 260 V"]);
      await own.alarms.updateRule({ ...RULE, id, operator: "lt", threshold: 100, durationSec: 0 });
      expect(await open()).toEqual([]);

      await measure(90);
      expect(await open()).toHaveLength(1);
      await own.alarms.toggleRule({ id, enabled: false });
      await measure(90);
      expect(await open()).toEqual([]);
      await own.alarms.toggleRule({ id, enabled: true });
      await measure(90);
      expect(await open()).toHaveLength(1);
      await own.notifications.createSuppression({ scope: "rule", refId: id, reason: "being changed", ...hour() });
      await own.alarms.deleteRule({ id });
      expect(await open()).toEqual([]);
      expect(await db.select().from(alarmBreachState)).toEqual([]);
      expect(await db.select().from(alarmSuppressions)).toEqual([]);
    });

    it("are refused when they could never work", async () => {
      const own = await as(a.engineer);
      await expect(own.alarms.createRule({ ...RULE, metric: "gatewayOffline" })).rejects.toThrow("no rule is needed");
      await expect(own.alarms.createRule({ ...RULE, operator: "stuck", threshold: 5 })).rejects.toThrow("between one minute and seven days");
      await expect(own.alarms.createRule({ ...RULE, threshold: Number.NaN })).rejects.toMatchObject({ code: "BAD_REQUEST" });
      await expect(own.alarms.createRule({ ...RULE, durationSec: 100_000 })).rejects.toMatchObject({ code: "BAD_REQUEST" });
    });
  });

  describe("channels", () => {
    const MAIL = { name: "Shift", type: "email" as const, target: "shift@plant.example" };

    it("belong to one organisation, or to the platform for everybody", async () => {
      const [own, other, su] = [await as(a.engineer), await as(b.engineer), await as(boss)];
      const { id } = await own.notifications.createChannel(MAIL);
      await expect(own.notifications.createChannel({ ...MAIL, orgId: null })).rejects.toMatchObject(forbidden);
      await expect(su.notifications.createChannel(MAIL)).rejects.toMatchObject({ code: "BAD_REQUEST" });
      await expect(su.notifications.createChannel({ ...MAIL, orgId: 99_999 })).rejects.toMatchObject({ code: "NOT_FOUND" });
      const { id: shared } = await su.notifications.createChannel({ ...MAIL, name: "Platform", target: "platform@example.com", orgId: null, language: "mk" });
      await su.notifications.createChannel({ ...MAIL, name: "For Wind", orgId: b.org });

      expect((await own.notifications.channels()).map((c) => [c.name, c.target, c.everybody, c.mayChange]).reverse()).toEqual([
        ["Shift", "shift@plant.example", false, true],
        ["Platform", null, true, false],
      ]);
      expect((await su.notifications.channels()).map((c) => [c.name, c.target, c.orgName, c.language]).reverse()).toEqual([
        ["Shift", "shift@plant.example", "Sun Ltd", "en"],
        ["Platform", "platform@example.com", null, "mk"],
        ["For Wind", "shift@plant.example", "Wind Ltd", "en"],
      ]);
      for (const [caller, channel] of [[other, id], [own, shared]] as const) {
        for (const act of [
          () => caller.notifications.updateChannel({ id: channel, name: "Mine" }),
          () => caller.notifications.testChannel({ id: channel }),
          () => caller.notifications.removeChannel({ id: channel }),
          () => caller.notifications.createShift({ channelId: channel }),
        ]) {
          await expect(act()).rejects.toMatchObject(forbidden);
        }
      }
      expect(await db.select().from(notificationChannels)).toHaveLength(3);
      expect(await db.select().from(onCallShifts)).toEqual([]);
    });

    it("keep their secrets, and can be changed without giving them again", async () => {
      const own = await as(a.engineer);
      const { id: chat } = await own.notifications.createChannel({ name: "Chat", type: "telegram", target: `${TOKEN}:-100123` });
      const { id: hook } = await own.notifications.createChannel({ name: "Hook", type: "webhook", target: "https://hooks.example/T00/secret-path" });
      const seen = JSON.stringify(await own.notifications.channels());
      expect(seen).not.toContain(TOKEN);
      expect(seen).not.toContain("secret-path");
      expect((await own.notifications.channels()).map((c) => c.target)).toEqual(["https://hooks.example/…", "123456789:… → -100123"]);
      expect(JSON.stringify(await db.select().from(auditLog))).not.toMatch(/AAHdq|secret-path/);

      await own.notifications.updateChannel({ id: chat, name: "Night", escalation: true, language: "mk", enabled: false });
      expect((await db.select().from(notificationChannels).where(eq(notificationChannels.id, chat)))[0]).toMatchObject({
        name: "Night", escalation: 1, language: "mk", enabled: 0, target: `${TOKEN}:-100123`,
      });
      await expect(own.notifications.updateChannel({ id: hook, target: "http://10.0.0.1/x" })).rejects.toThrow("must start with https://");
      await expect(own.notifications.updateChannel({ id: chat, target: "a@b.example" })).rejects.toThrow("For Telegram");
      await expect(own.notifications.createChannel({ name: "x", type: "webhook", target: "https://169.254.169.254/latest" })).rejects.toThrow("private network");
      await own.notifications.updateChannel({ id: hook, target: "https://other.example/new" });
      expect((await db.select().from(notificationChannels).where(eq(notificationChannels.id, hook)))[0].target).toBe("https://other.example/new");
    });

    it("can be tried out, now and then", async () => {
      vi.stubEnv("TELEGRAM_API_URL", `${receiver.url}/telegram`);
      vi.stubEnv("WEBHOOK_ALLOW_PRIVATE", "true");
      const own = await as(a.engineer);
      const { id: chat } = await own.notifications.createChannel({ name: "Смена", type: "telegram", target: `${TOKEN}:-100123`, language: "mk" });
      expect(await own.notifications.testChannel({ id: chat })).toEqual({ sent: true, error: null });
      expect(receiver.got.map((r) => r.body.text)).toEqual(["Ова е проба на каналот „Смена“. Алармите ќе пристигнуваат тука."]);
      await expect(own.notifications.testChannel({ id: chat })).rejects.toMatchObject({ code: "TOO_MANY_REQUESTS" });
      receiver.answer = () => ({ status: 403, body: { ok: false, description: "Forbidden: bot was kicked from the group chat" } });
      const { id: second } = await own.notifications.createChannel({ name: "Kicked", type: "telegram", target: `${TOKEN}:-100124` });
      expect(await own.notifications.testChannel({ id: second })).toEqual({ sent: false, error: "Telegram: Forbidden: bot was kicked from the group chat" });
    });

    it("show how the last message went, and leave nothing behind when they go", async () => {
      vi.stubEnv("WEBHOOK_ALLOW_PRIVATE", "true");
      const { messages } = await import("../api/alarms/deliver");
      const [own, other, su] = [await as(a.engineer), await as(b.engineer), await as(boss)];
      const { id } = await own.notifications.createChannel({ name: "Hook", type: "webhook", target: `${receiver.url}/a` });
      const { id: shared } = await su.notifications.createChannel({ name: "All", type: "webhook", target: `${receiver.url}/all`, orgId: null });
      await own.notifications.createShift({ channelId: id });
      receiver.answer = (r) => (r.path === "/all" ? { status: 404 } : {});
      await raise(a);
      await raise(null, "platformWatchdogMqtt"); // no device, no organisation
      await messages.run();
      await messages.run(); // a channel that has just refused one is left alone for a while

      const last = async (c: typeof own) => Object.fromEntries((await c.notifications.channels()).map((r) => [r.name, r.last && [r.last.status, r.last.error]]));
      expect(await last(own)).toEqual({ Hook: ["sent", null], All: ["failed", null] }); // what the platform's channel answers is not told
      expect(await last(su)).toEqual({ Hook: ["sent", null], All: ["failed", "HTTP 404"] });
      const history = async (c: typeof own) => (await c.notifications.deliveries({})).map((d) => [d.channelName, d.alarm, d.status, d.error]).reverse();
      expect(await history(own)).toEqual([
        ["Hook", "voltageL1 is wrong", "sent", null],
        ["All", "voltageL1 is wrong", "failed", null],
      ]);
      expect(await history(other)).toEqual([]);
      expect(await history(su)).toEqual([
        ["Hook", "voltageL1 is wrong", "sent", null],
        ["All", "voltageL1 is wrong", "failed", "HTTP 404"],
        ["All", "platformWatchdogMqtt is wrong", "failed", "HTTP 404"],
      ]);

      await own.notifications.removeChannel({ id });
      expect((await db.select().from(alarmNotifications)).map((n) => n.channelId)).toEqual([shared, shared]);
      expect(await db.select().from(onCallShifts)).toEqual([]);
    });
  });

  describe("planned work and silences", () => {
    it("hold for the organisation of the site, whoever writes them down", async () => {
      const [own, other, su] = [await as(a.operator), await as(b.operator), await as(boss)];
      await expect((await as(a.viewer)).notifications.createMaintenance({ siteId: a.site, ...hour() })).rejects.toMatchObject(forbidden);
      await expect(own.notifications.createMaintenance({ siteId: b.site, ...hour() })).rejects.toMatchObject(forbidden);
      await expect(su.notifications.createMaintenance(hour())).rejects.toMatchObject({ code: "BAD_REQUEST" });
      const { id: theirs } = await other.notifications.createMaintenance(hour()); // every site of theirs
      const { id } = await su.notifications.createMaintenance({ siteId: a.site, note: "Transformer", ...hour() });
      expect(await own.notifications.maintenance()).toMatchObject([{ id, siteName: "Plant", orgId: a.org, everybody: false, mayChange: true, note: "Transformer" }]);
      expect((await other.notifications.maintenance()).map((w) => w.id)).toEqual([theirs]);

      await raise(a);
      await raise(b);
      expect((await db.select().from(alarms).orderBy(asc(alarms.id))).map((r) => r.suppressedReason)).toEqual(["Planned work: Transformer", "Planned work"]);
      await expect(own.notifications.endMaintenance({ id: theirs })).rejects.toMatchObject(forbidden);
      await own.notifications.endMaintenance({ id });
      await raise(a, "voltageL2");
      expect((await db.select().from(alarms).orderBy(asc(alarms.id))).at(-1)!.suppressedReason).toBeNull();
    });

    it("stay on record once they have begun", async () => {
      const own = await as(a.operator);
      const { id: running } = await own.notifications.createMaintenance({ siteId: a.site, ...hour() });
      const { id: coming } = await own.notifications.createMaintenance({ siteId: a.site, startsAt: new Date(Date.now() + HOUR), endsAt: new Date(Date.now() + 2 * HOUR) });
      await own.notifications.endMaintenance({ id: running });
      await own.notifications.endMaintenance({ id: coming });
      const left = await db.select().from(maintenanceWindows);
      expect(left.map((w) => w.id)).toEqual([running]);
      expect(left[0].endsAt.getTime()).toBeLessThanOrEqual(Date.now());
      await expect(own.notifications.endMaintenance({ id: running })).rejects.toMatchObject({ code: "CONFLICT" });
      await expect(own.notifications.createMaintenance({ siteId: a.site, startsAt: new Date(Date.now() - HOUR), endsAt: new Date(Date.now() - 1000) })).rejects.toThrow("in the future");
      await expect(own.notifications.createMaintenance({ siteId: a.site, startsAt: new Date(), endsAt: new Date(Date.now() - 1000) })).rejects.toThrow("after the beginning");
    });

    it("of a rule for everybody are each organisation's own", async () => {
      const [own, other, su] = [await as(a.operator), await as(b.operator), await as(boss)];
      const { id: shared } = await su.alarms.createRule({ name: "Everybody's", metric: "voltageL1", operator: "gt", threshold: 253, orgId: null });
      const { id: ofB } = await (await as(b.engineer)).alarms.createRule({ name: "Theirs", metric: "voltageL1", operator: "gt", threshold: 253 });
      const silence = { reason: "Known, ordered a new one", ...hour() };
      await own.notifications.createSuppression({ scope: "rule", refId: shared, ...silence });
      for (const target of [
        { scope: "rule" as const, refId: ofB },
        { scope: "meter" as const, refId: b.meter.id },
        { scope: "site" as const, refId: b.site },
      ]) {
        await expect(own.notifications.createSuppression({ ...target, ...silence })).rejects.toMatchObject(forbidden);
      }
      await expect(own.notifications.createSuppression({ scope: "rule", refId: 99_999, ...silence })).rejects.toMatchObject({ code: "NOT_FOUND" });
      await expect(own.notifications.createSuppression({ scope: "meter", refId: a.meter.id, ...silence, reason: " " })).rejects.toMatchObject({ code: "BAD_REQUEST" });
      expect(await own.notifications.suppressions()).toMatchObject([{ about: "Everybody's", by: a.operator.name, orgName: "Sun Ltd", everybody: false, mayChange: true }]);
      expect(await other.notifications.suppressions()).toEqual([]);

      await watch.check(a.meter, { voltageL1: 260 });
      await watch.check(b.meter, { voltageL1: 260 });
      const told = Object.fromEntries((await db.select().from(alarms).where(eq(alarms.ruleId, shared))).map((r) => [r.meterId, r.suppressedReason]));
      expect(told).toEqual({ [a.meter.id]: "Known, ordered a new one", [b.meter.id]: null });

      const [{ id }] = await own.notifications.suppressions();
      await expect(other.notifications.endSuppression({ id })).rejects.toMatchObject(forbidden);
      await own.notifications.endSuppression({ id });
      expect((await own.notifications.suppressions())[0].endsAt.getTime()).toBeLessThanOrEqual(Date.now());
    });
  });

  it("shifts belong to the owner of their channel", async () => {
    const [own, other, su] = [await as(a.engineer), await as(b.engineer), await as(boss)];
    const { id: channel } = await own.notifications.createChannel({ name: "Shift", type: "email", target: "shift@plant.example" });
    // Written down by the platform's people, and still theirs.
    const { id } = await su.notifications.createShift({ channelId: channel, dayOfWeekMask: 62, startMin: 480, endMin: 960, timezone: "Europe/Skopje" });
    expect(await own.notifications.onCall()).toMatchObject([{ id, channelName: "Shift", orgId: a.org, everybody: false, mayChange: true }]);
    expect(await other.notifications.onCall()).toEqual([]);
    await expect(other.notifications.toggleShift({ id, enabled: false })).rejects.toMatchObject(forbidden);
    await expect(other.notifications.removeShift({ id })).rejects.toMatchObject(forbidden);
    await expect(own.notifications.createShift({ channelId: channel, dayOfWeekMask: 0 })).rejects.toThrow("no day of the week");
    await expect(own.notifications.createShift({ channelId: channel, timezone: "Mars/Olympus" })).rejects.toThrow("Unknown time zone");
    await own.notifications.toggleShift({ id, enabled: false });
    expect((await own.notifications.onCall())[0].enabled).toBe(false);
    await own.notifications.removeShift({ id });
    expect(await own.notifications.onCall()).toEqual([]);
  });

  it("the state of directly connected devices is shown to their owner", async () => {
    const service = await import("../api/poller/service");
    const device = (orgId: number) => ({ id: orgId, orgId, name: `Inverter ${orgId}`, host: "10.0.0.5" });
    vi.spyOn(service, "getPollerStatus").mockReturnValue({ running: true, devices: [device(a.org), device(b.org)] } as never);
    expect((await (await as(a.viewer)).poller.status()).devices.map((d) => d.id)).toEqual([a.org]);
    expect((await (await as(boss)).poller.status()).devices.map((d) => d.id)).toEqual([a.org, b.org]);
  });
});
