// From an alarm to the people and systems that are to hear of it, through a
// real queue to something that listens.
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { asc, eq } from "drizzle-orm";
import { WEBHOOK_EVENTS } from "@contracts/webhook-events";
import {
  alarmNotifications,
  alarmRules,
  alarms,
  alarmSuppressions,
  maintenanceWindows,
  notificationChannels,
  onCallShifts,
  webhookDeliveries,
  webhookSubscriptions,
} from "@db/schema";
import type { Meter, User } from "@db/schema";
import { createTestDatabase, MYSQL_TEST_URL } from "./helpers/database";
import { addGateway, addMeter, addSite } from "./helpers/plant";
import { Receiver } from "./helpers/receiver";
import { addOrg, addUser } from "./helpers/tenants";

type InsertNotificationChannel = typeof notificationChannels.$inferInsert;

const TOKEN = "123456789:AAHdqTcvCH1vGWJxfSeofSAs0K5PALDsaw";
const MINUTE = 60_000;

describe.skipIf(!MYSQL_TEST_URL)("messages about alarms", () => {
  let db: ReturnType<(typeof import("../api/queries/connection"))["getDb"]>;
  let drop: () => Promise<void>;
  let receiver: Receiver;
  let system: typeof import("../api/alarms/system");
  let deliver: typeof import("../api/alarms/deliver");
  let sweep: typeof import("../api/alarms/sweep");
  let quiet: typeof import("../api/alarms/quiet");
  let org: { a: number; b: number };
  let site: number;
  let meter: { a: Meter; b: Meter };
  let person: User;

  beforeAll(async () => {
    receiver = await Receiver.listen();
    vi.stubEnv("WEBHOOK_ALLOW_PRIVATE", "true");
    vi.stubEnv("TELEGRAM_API_URL", `${receiver.url}/telegram`);
    vi.stubEnv("PUBLIC_URL", "https://plant.example/");
    ({ drop } = await createTestDatabase("messages"));
    db = (await import("../api/queries/connection")).getDb();
    system = await import("../api/alarms/system");
    deliver = await import("../api/alarms/deliver");
    sweep = await import("../api/alarms/sweep");
    quiet = await import("../api/alarms/quiet");
    org = { a: await addOrg(db, "Sun Ltd"), b: await addOrg(db, "Wind Ltd") };
    site = await addSite(db, "Europe/Skopje", org.a);
    meter = {
      a: await addMeter(db, await addGateway(db, "json", site, org.a), "PEM3000", { name: "Main meter" }),
      b: await addMeter(db, await addGateway(db, "json", undefined, org.b), "PEM3000"),
    };
    person = await addUser(db, org.a, "operator", { name: "Vesna" });
  });
  afterAll(async () => {
    vi.unstubAllEnvs();
    await receiver.close();
    await drop();
  });
  beforeEach(async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    // Messages leave when a test says so.
    vi.spyOn(deliver.messages, "soon").mockImplementation(() => undefined);
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    receiver.reset();
    quiet.forgetMaintenance();
    for (const table of [alarms, alarmRules, alarmNotifications, notificationChannels, onCallShifts, alarmSuppressions, maintenanceWindows, webhookDeliveries, webhookSubscriptions]) {
      await db.delete(table);
    }
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  const later = (ms: number) => vi.setSystemTime(Date.now() + ms);
  const run = () => deliver.messages.run();
  let n = 0;
  const addChannel = async (over: Partial<InsertNotificationChannel> = {}): Promise<{ id: number; path: string }> => {
    const path = `/hook-${++n}`;
    const [{ id }] = await db
      .insert(notificationChannels)
      .values({ name: `Channel ${n}`, type: "webhook", target: `${receiver.url}${path}`, orgId: org.a, ...over })
      .$returningId();
    return { id, path };
  };
  const telegram = (over: Partial<InsertNotificationChannel> = {}) => addChannel({ type: "telegram", target: `${TOKEN}:-100${++n}`, ...over });
  const raise = async (metric = `m${++n}`, over: Partial<Parameters<typeof system.openAlarm>[0]> = {}): Promise<number> => {
    expect(await system.openAlarm({ meterId: meter.a.id, metric, message: `${metric} is wrong`, severity: "warning", ...over })).toBe(true);
    return (await db.select({ id: alarms.id }).from(alarms).orderBy(asc(alarms.id))).at(-1)!.id;
  };
  const close = (id: number, by: number | null = null) => system.closeAlarms(eq(alarms.id, id), { by });
  const rows = () => db.select().from(alarmNotifications).orderBy(asc(alarmNotifications.id));
  const alarmRow = async (id: number) => (await db.select().from(alarms).where(eq(alarms.id, id)))[0];
  const texts = () => receiver.at("/telegram").map((r) => String(r.body.text));

  it("go to the channels of its organisation and to those of the platform", async () => {
    const [own, everybody, theirs, off, second] = [
      await addChannel(),
      await addChannel({ orgId: null }),
      await addChannel({ orgId: org.b }),
      await addChannel({ enabled: 0 }),
      await addChannel({ escalation: 1 }),
    ];
    const id = await raise("voltageL1", { message: "Overvoltage: Voltage L1 is 256 V, above 253 V", value: 256, threshold: 253 });
    expect(receiver.got).toEqual([]);
    await run();
    expect([own, everybody, theirs, off, second].map((c) => receiver.at(c.path).length)).toEqual([1, 1, 0, 0, 0]);
    expect(receiver.at(own.path)[0].body).toMatchObject({
      kind: "initial",
      alarmId: id,
      message: "Overvoltage: Voltage L1 is 256 V, above 253 V",
      severity: "warning",
      status: "active",
      value: 256,
      threshold: 253,
      meterId: meter.a.id,
      meterName: "Main meter",
      siteId: site,
      siteName: "Plant",
      resolvedAt: null,
    });
    expect(await rows()).toMatchObject([
      { channelId: own.id, status: "sent", attempts: 1, orgId: org.a, error: null, nextAttemptAt: null, sentAt: expect.any(Date) },
      { channelId: everybody.id, status: "sent", orgId: org.a },
    ]);
    await run();
    expect(receiver.got.length).toBe(2);
  });

  it("are text for people, in the language of the channel and the time of the site", async () => {
    await telegram();
    await telegram({ language: "mk", orgId: null });
    vi.setSystemTime(Date.parse("2027-01-10T10:05:30Z"));
    const id = await raise("voltageL1", { message: "Overvoltage: Voltage L1 is 256.4 V, above 253 V for 1 min", severity: "critical" });
    await db.update(alarmNotifications).set({ nextAttemptAt: new Date() });
    await run();
    expect(texts()).toEqual(
      expect.arrayContaining([
        [
          "Alarm: Overvoltage: Voltage L1 is 256.4 V, above 253 V for 1 min",
          "",
          "Device: Main meter",
          "Site: Plant",
          "Severity: Critical",
          "Since: 2027-01-10 11:05 (Europe/Skopje)",
          "",
          "https://plant.example/alarms",
        ].join("\n"),
        [
          "Аларм: Пренапон: Напон L1 е 256,4 V, над 253 V веќе 1 мин",
          "",
          "Уред: Main meter",
          "Локација: Plant",
          "Организација: Sun Ltd",
          "Тежина: Критично",
          "Од: 10.01.2027 11:05 (Europe/Skopje)",
          "",
          "https://plant.example/alarms",
        ].join("\n"),
      ]),
    );
    receiver.reset();
    later(10 * MINUTE);
    await close(id, person.id);
    await run();
    expect(texts()).toContain(
      [
        "Closed: Overvoltage: Voltage L1 is 256.4 V, above 253 V for 1 min",
        "",
        "Device: Main meter",
        "Site: Plant",
        "Severity: Critical",
        "Since: 2027-01-10 11:05 (Europe/Skopje)",
        "Until: 2027-01-10 11:15 (Europe/Skopje)",
        "Closed by: Vesna",
        "",
        "https://plant.example/alarms",
      ].join("\n"),
    );
  });

  it("that belong together come as one, the worst first", async () => {
    await telegram();
    const hook = await addChannel();
    await raise("a", { severity: "info" });
    later(1000);
    await raise("b");
    await raise("c", { severity: "critical" });
    await run();
    expect(texts()).toHaveLength(1);
    expect(texts()[0].split("\n").filter((l) => l.startsWith("Alarm:"))).toEqual(["Alarm: c is wrong", "Alarm: b is wrong", "Alarm: a is wrong"]);
    expect(texts()[0]).toContain("Plant · Main meter · Critical · ");
    expect(receiver.at(hook.path).map((r) => r.body.message)).toEqual(["a is wrong", "b is wrong", "c is wrong"]);

    receiver.reset();
    for (let i = 0; i < 60; i++) await raise(`long-${i}`, { message: `${i} ${"x".repeat(150)}` });
    await run();
    expect(texts()).toHaveLength(1);
    expect(texts()[0].length).toBeLessThanOrEqual(4096);
    const told = texts()[0].match(/Alarm: /g)!.length;
    expect(texts()[0]).toContain(`… and ${60 - told} more`);
    expect(new Set((await rows()).map((r) => r.status))).toEqual(new Set(["sent"]));
  });

  it("are tried again while there is a use in it, then given up", async () => {
    const { path } = await addChannel();
    receiver.answer = () => ({ status: 503 });
    await raise("x");
    await run();
    expect(await rows()).toMatchObject([{ status: "pending", attempts: 1, error: "HTTP 503", sentAt: null }]);
    await run();
    expect(receiver.at(path)).toHaveLength(1); // not yet
    later(20_000);
    await run();
    expect(receiver.at(path)).toHaveLength(2);
    receiver.answer = () => ({});
    later(MINUTE);
    await run();
    expect(await rows()).toMatchObject([{ status: "sent", attempts: 3, error: null }]);

    receiver.answer = () => ({ status: 500 });
    await raise("y");
    const attempts: number[] = [];
    for (let t = 0; t < 150; t++) {
      const before = receiver.got.length;
      await run();
      if (receiver.got.length > before) attempts.push(t);
      later(MINUTE);
    }
    expect((await rows())[1]).toMatchObject({ status: "failed", error: "HTTP 500", nextAttemptAt: null });
    expect(attempts.length).toBeGreaterThan(12);
    expect(attempts.at(-1)).toBeGreaterThanOrEqual(120);
    expect(attempts.at(-1)).toBeLessThan(135);
    expect(Math.max(...attempts.slice(1).map((t, i) => t - attempts[i]))).toBeLessThanOrEqual(11);
  });

  it("are not repeated to a channel that will never take them", async () => {
    const { path } = await addChannel();
    receiver.answer = () => ({ status: 404 });
    await raise("x");
    await run();
    later(60 * MINUTE);
    await run();
    expect(receiver.at(path)).toHaveLength(1);
    expect(await rows()).toMatchObject([{ status: "failed", error: "HTTP 404", attempts: 1 }]);
  });

  it("do not follow a redirect to an address that nobody has checked", async () => {
    const { path } = await addChannel();
    receiver.answer = () => ({ status: 302, headers: { location: `${receiver.url}/internal` } });
    await raise("x");
    await run();
    expect(receiver.at("/internal")).toEqual([]);
    expect(receiver.at(path)).toHaveLength(1);
    expect(await rows()).toMatchObject([{ status: "pending", error: "HTTP 302" }]);
  });

  it("wait for as long as the receiver asks for, and others are served meanwhile", async () => {
    const chat = await telegram();
    const hook = await addChannel();
    await raise("a");
    receiver.answer = (r) =>
      r.path.startsWith("/telegram") ? { status: 429, body: { ok: false, description: "Too Many Requests: retry after 300", parameters: { retry_after: 300 } } } : {};
    await run();
    await raise("b");
    later(2 * MINUTE);
    receiver.answer = () => ({});
    await run();
    const of = async (id: number) => (await rows()).filter((r) => r.channelId === id).map((r) => r.status);
    expect(await of(hook.id)).toEqual(["sent", "sent"]);
    expect(await of(chat.id)).toEqual(["pending", "sent"]); // b was written after the answer
    later(4 * MINUTE);
    await run();
    expect(await of(chat.id)).toEqual(["sent", "sent"]);
  });

  it("follow a Telegram group that has become another one", async () => {
    const chat = await telegram({ target: `${TOKEN}:-42` });
    receiver.answer = (r) =>
      r.body.chat_id === "-42"
        ? { status: 400, body: { ok: false, description: "Bad Request: group chat was upgraded to a supergroup chat", parameters: { migrate_to_chat_id: -100777 } } }
        : {};
    await raise("x");
    await run();
    later(20_000);
    await run();
    expect(receiver.got.map((r) => r.body.chat_id)).toEqual(["-42", "-100777"]);
    expect(await rows()).toMatchObject([{ status: "sent" }]);
    expect(await db.select().from(notificationChannels)).toMatchObject([{ id: chat.id, target: `${TOKEN}:-100777` }]);
  });

  it("do not wait for a receiver that is slow to answer", async () => {
    const [slow, quick] = [await addChannel(), await addChannel()];
    let answer: () => void = () => undefined;
    receiver.answer = (r) => (r.path === slow.path ? new Promise((resolve) => (answer = () => resolve({}))) : {});
    await raise("a");
    const first = run();
    await vi.waitFor(() => expect(receiver.at(quick.path)).toHaveLength(1));
    await vi.waitFor(() => expect(receiver.at(slow.path)).toHaveLength(1));
    await raise("b");
    await run(); // serves the quick one, and leaves the other to who is at it
    expect(receiver.at(quick.path)).toHaveLength(2);
    expect(receiver.at(slow.path)).toHaveLength(1);
    receiver.answer = () => ({});
    answer();
    await first;
    expect(receiver.at(slow.path)).toHaveLength(2);
    expect((await rows()).map((r) => r.status)).toEqual(["sent", "sent", "sent", "sent"]);
  });

  it("are sent once, however many replicas are at work, and again if one of them dies", async () => {
    const hooks = [await addChannel(), await addChannel(), await addChannel()];
    for (let i = 0; i < 12; i++) await raise(`m${i}`);
    vi.resetModules();
    const other = (await import("../api/alarms/deliver")).messages;
    expect(other).not.toBe(deliver.messages);
    await Promise.all([run(), other.run()]);
    await Promise.all([run(), other.run()]);
    for (const { path } of hooks) {
      const ids = receiver.at(path).map((r) => r.body.alarmId);
      expect(ids).toHaveLength(12);
      expect(new Set(ids).size).toBe(12);
    }

    // Claimed by one that has not come back.
    receiver.reset();
    await raise("last");
    await db.update(alarmNotifications).set({ attempts: 1, nextAttemptAt: new Date(Date.now() + 2 * MINUTE) }).where(eq(alarmNotifications.status, "pending"));
    await run();
    expect(receiver.got).toEqual([]);
    later(2 * MINUTE + 1000);
    await run();
    expect(receiver.got).toHaveLength(3);
  });

  describe("when it is over", () => {
    it("go to those who have been told, whether on duty or not", async () => {
      const [told, later1] = [await addChannel(), await addChannel()];
      const id = await raise("x");
      await run();
      const third = await addChannel();
      // Nobody but the second is on duty by now.
      await db.insert(onCallShifts).values({ channelId: later1.id, dayOfWeekMask: 127, startMin: 0, endMin: 0, timezone: "UTC", orgId: org.a });
      await close(id);
      await run();
      expect(receiver.at(told.path).map((r) => [r.body.kind, r.body.status])).toEqual([
        ["initial", "active"],
        ["resolved", "resolved"],
      ]);
      expect(receiver.at(third.path)).toEqual([]);
    });

    it("are one text when the first has not gone out yet, and two for a program", async () => {
      await telegram();
      const hook = await addChannel();
      const id = await raise("x");
      await close(id);
      await run();
      await run();
      expect(texts().map((t) => t.split("\n")[0])).toEqual(["Over: x is wrong"]);
      expect(receiver.at(hook.path).map((r) => [r.body.kind, r.body.status])).toEqual([
        ["initial", "resolved"],
        ["resolved", "resolved"],
      ]);
    });

    it("follow the first when it ends while that is being sent", async () => {
      await telegram();
      const id = await raise("x");
      receiver.answer = async () => {
        if (receiver.got.length === 1) await close(id);
        return {};
      };
      await run();
      expect(texts().map((t) => t.split("\n")[0])).toEqual(["Alarm: x is wrong", "Over: x is wrong"]);
    });
  });

  describe("while it is silenced", () => {
    const silence = (over: Partial<typeof alarmSuppressions.$inferInsert> = {}) =>
      db.insert(alarmSuppressions).values({
        scope: "meter",
        refId: meter.a.id,
        startsAt: new Date(Date.now() - MINUTE),
        endsAt: new Date(Date.now() + 30 * MINUTE),
        reason: "Transformer is being replaced",
        orgId: org.a,
        ...over,
      });

    it("wait until it no longer is, if it is still there", async () => {
      const { path } = await addChannel();
      const { id: subscription } = (await db.insert(webhookSubscriptions).values({ name: "s", url: `${receiver.url}/erp`, events: WEBHOOK_EVENTS, secret: "s", orgId: org.a }).$returningId())[0];
      await silence();
      const [stays, goes] = [await raise("a"), await raise("b")];
      await sweep.alarmSweep();
      await run();
      expect(receiver.at(path)).toEqual([]);
      expect(await alarmRow(stays)).toMatchObject({ suppressedReason: "Transformer is being replaced", announcedAt: null });
      await close(goes);
      later(31 * MINUTE);
      await sweep.alarmSweep();
      await run();
      expect(receiver.at(path).map((r) => r.body.message)).toEqual(["a is wrong"]);
      expect(await alarmRow(stays)).toMatchObject({ suppressedReason: null, announcedAt: expect.any(Date) });
      await sweep.alarmSweep();
      await run();
      expect(receiver.at(path)).toHaveLength(1);
      const events = await db.select().from(webhookDeliveries).where(eq(webhookDeliveries.subscriptionId, subscription)).orderBy(asc(webhookDeliveries.id));
      expect(events.map((e) => e.event)).toEqual(["alarm.suppressed", "alarm.suppressed", "alarm.resolved", "alarm.raised"]);
    });

    it("are not held up by a silence of somebody else", async () => {
      const { path } = await addChannel();
      await silence({ orgId: org.b });
      await db.insert(maintenanceWindows).values({ siteId: null, startsAt: new Date(Date.now() - MINUTE), endsAt: new Date(Date.now() + 60 * MINUTE), orgId: org.b });
      await raise("a");
      await run();
      expect(receiver.at(path)).toHaveLength(1);
    });

    it("stay in the queue when somebody silences it in time", async () => {
      const { path } = await addChannel();
      await raise("a");
      await silence();
      await run();
      expect(receiver.at(path)).toEqual([]);
      expect(await rows()).toMatchObject([{ status: "pending", attempts: 0, error: "Transformer is being replaced" }]);
      later(31 * MINUTE);
      await run();
      expect(receiver.at(path)).toHaveLength(1);
    });
  });

  describe("when nobody reacts", () => {
    it("go to the next ones, however many alarms there are", async () => {
      const [first, second, theirs] = [await addChannel(), await telegram({ escalation: 1 }), await addChannel({ escalation: 1, orgId: org.b })];
      for (let i = 0; i < 130; i++) await raise(`m${i}`);
      const seen = await raise("seen");
      await system.openAlarm({ meterId: meter.b.id, metric: "other", message: "other is wrong" });
      await db.update(alarms).set({ status: "acknowledged" }).where(eq(alarms.id, seen));
      await sweep.alarmSweep();
      await run();
      const escalated = async (id: number) => (await rows()).filter((r) => r.kind === "escalation" && r.channelId === id);
      expect(await escalated(second.id)).toEqual([]);
      later(16 * MINUTE);
      await sweep.alarmSweep();
      expect(await escalated(second.id)).toHaveLength(130);
      expect(await escalated(theirs.id)).toHaveLength(1);
      expect(await escalated(first.id)).toEqual([]);
      await run();
      expect(new Set((await escalated(second.id)).map((r) => r.status))).toEqual(new Set(["sent"]));
      expect(texts().at(0)).toContain("Nobody has reacted: ");
      later(MINUTE);
      await sweep.alarmSweep();
      expect((await rows()).filter((r) => r.status === "pending")).toEqual([]);
    }, 60_000);

    it("are not sent after all to somebody new when it has been seen to meanwhile", async () => {
      await addChannel();
      const second = await addChannel({ escalation: 1 });
      const [seen, over] = [await raise("a"), await raise("b")];
      later(16 * MINUTE);
      await sweep.alarmSweep();
      await db.update(alarms).set({ status: "acknowledged" }).where(eq(alarms.id, seen));
      await close(over);
      await run();
      expect(receiver.at(second.path)).toEqual([]);
      expect((await rows()).filter((r) => r.channelId === second.id)).toMatchObject([
        { status: "skipped", error: "Acknowledged before it was sent" },
        { status: "skipped", error: "Over before it was sent" },
      ]);
    });
  });

  it("go to who is on duty, of each owner's own channels", async () => {
    const [a1, a2, all1, all2] = [await addChannel(), await addChannel(), await addChannel({ orgId: null }), await addChannel({ orgId: null })];
    // At the platform only the second is on duty. The organisation has no shifts.
    await db.insert(onCallShifts).values({ channelId: all2.id, dayOfWeekMask: 127, startMin: 0, endMin: 0, timezone: "UTC", orgId: null });
    await raise("x");
    await run();
    expect([a1, a2, all1, all2].map((c) => receiver.at(c.path).length)).toEqual([1, 1, 0, 1]);
  });

  it("leave no trace of a channel that is switched off or gone", async () => {
    const [off, gone, on] = [await addChannel(), await addChannel(), await addChannel()];
    const id = await raise("x");
    await db.update(notificationChannels).set({ enabled: 0 }).where(eq(notificationChannels.id, off.id));
    await db.delete(notificationChannels).where(eq(notificationChannels.id, gone.id));
    await run();
    expect(receiver.got.map((r) => r.path)).toEqual([on.path]);
    expect(await rows()).toMatchObject([{ status: "skipped", error: "The channel is switched off" }, { status: "skipped" }, { status: "sent" }]);
    await close(id);
    await run();
    expect(receiver.got.map((r) => r.path)).toEqual([on.path, on.path]);
  });
});
