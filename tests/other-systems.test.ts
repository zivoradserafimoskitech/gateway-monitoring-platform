// What lets other systems in and what tells them: keys for the REST interface
// and subscriptions, and whose they are.
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { eq } from "drizzle-orm";
import { scopesFor, type KeyRight } from "@contracts/api-scopes";
import { apiKeys, auditLog, webhookDeliveries, webhookSubscriptions } from "@db/schema";
import type { Meter, User } from "@db/schema";
import { createTestDatabase, MYSQL_TEST_URL } from "./helpers/database";
import { addGateway, addMeter, addSite } from "./helpers/plant";
import { addOrg, addUser, as } from "./helpers/tenants";

const DAY = 86_400_000;
const WHERE = "https://receiver.example/in";

describe.skipIf(!MYSQL_TEST_URL)("other systems", () => {
  let db: ReturnType<(typeof import("../api/queries/connection"))["getDb"]>;
  let drop: () => Promise<void>;
  let rest: (typeof import("../api/rest/v1"))["restV1"];
  let emit: (typeof import("../api/webhooks/dispatch"))["emit"];
  let a: { org: number; site: number; meter: Meter; admin: User; engineer: User };
  let b: { org: number; admin: User };
  let boss: User;

  beforeAll(async () => {
    ({ drop } = await createTestDatabase("others"));
    db = (await import("../api/queries/connection")).getDb();
    ({ restV1: rest } = await import("../api/rest/v1"));
    const dispatch = await import("../api/webhooks/dispatch");
    ({ emit } = dispatch);
    vi.spyOn(dispatch.webhooks, "soon").mockImplementation(() => undefined);
    const sun = await addOrg(db, "Sun Ltd");
    const wind = await addOrg(db, "Wind Ltd");
    const site = await addSite(db, "UTC", sun);
    a = {
      org: sun,
      site,
      meter: await addMeter(db, await addGateway(db, "json", site, sun), "PEM3000"),
      admin: await addUser(db, sun, "admin"),
      engineer: await addUser(db, sun, "engineer"),
    };
    b = { org: wind, admin: await addUser(db, wind, "admin") };
    boss = await addUser(db, await addOrg(db, "Platform"), "admin", { isSuperadmin: true });
  });
  afterAll(async () => {
    vi.restoreAllMocks();
    await drop();
  });
  beforeEach(async () => {
    for (const table of [apiKeys, webhookDeliveries, webhookSubscriptions, auditLog]) await db.delete(table);
  });

  const ask = async (key: string, path: string, body?: unknown) =>
    (
      await rest.request(path, {
        method: body === undefined ? "GET" : "PUT",
        headers: { authorization: `Bearer ${key}`, "content-type": "application/json" },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      })
    ).status;

  it("a key can do what is said of it, and no more", async () => {
    const caller = await as(a.admin);
    const can = async (rights: KeyRight[]) => {
      const { key } = await caller.apiKeys.create({ name: rights.join(), scopes: scopesFor(rights) });
      const from = new Date(Date.now() - DAY).toISOString();
      const to = new Date().toISOString();
      const said = {
        sites: await ask(key, "/sites"),
        history: await ask(key, `/devices/${a.meter.id}/telemetry?from=${from}&to=${to}&metrics=voltageL1&bucket=3600`),
        // Allowed, and then found to be no battery and no price list.
        plan: await ask(key, `/devices/${a.meter.id}/ems-plan`, {}),
        prices: await ask(key, "/tariffs/99999/prices", { prices: [] }),
      };
      return Object.entries(said).filter(([, status]) => status !== 403).map(([what]) => what);
    };
    expect(await can(["read"])).toEqual(["sites"]);
    expect(await can(["read", "history"])).toEqual(["sites", "history"]);
    expect(await can(["read", "plans"])).toEqual(["sites", "plan", "prices"]);
    expect(await can(["read", "history", "plans"])).toEqual(["sites", "history", "plan", "prices"]);
  });

  it("a key belongs to one organisation, and is refused as soon as it is revoked", async () => {
    const platform = await as(boss);
    await expect(platform.apiKeys.create({ name: "Of nobody" })).rejects.toMatchObject({ code: "BAD_REQUEST" });
    await expect(platform.apiKeys.create({ name: "Of nothing", orgId: 99_999 })).rejects.toThrow("Organization not found");
    const made = await platform.apiKeys.create({ name: "ERP", orgId: a.org });
    expect(await platform.apiKeys.list()).toEqual([expect.objectContaining({ id: made.id, name: "ERP", orgId: a.org, orgName: "Sun Ltd" })]);
    expect(await ask(made.key, "/sites")).toBe(200);

    // The other organisation knows nothing of it; its own can end it.
    const other = await as(b.admin);
    expect(await other.apiKeys.list()).toEqual([]);
    await expect(other.apiKeys.revoke({ id: made.id })).rejects.toMatchObject({ code: "FORBIDDEN" });
    await expect((await as(a.engineer)).apiKeys.list()).rejects.toMatchObject({ code: "FORBIDDEN" });
    const own = await as(a.admin);
    expect((await own.apiKeys.list()).map((k) => k.id)).toEqual([made.id]);
    await own.apiKeys.revoke({ id: made.id });
    expect(await ask(made.key, "/sites")).toBe(401);

    // Whose record it is: also for what the platform administrator did.
    const record = await db.select({ what: auditLog.procedure, orgId: auditLog.orgId, note: auditLog.summary }).from(auditLog).where(eq(auditLog.orgId, a.org));
    expect(record.filter((r) => r.note?.includes("ERP")).map((r) => r.what)).toEqual(["apiKeys.create", "apiKeys.revoke"]);
    expect(JSON.stringify(record)).not.toContain(made.key);
  });

  it("a key ends when it was said to", async () => {
    const caller = await as(a.admin);
    await expect(caller.apiKeys.create({ name: "Late", expiresAt: new Date(Date.now() - DAY).toISOString() })).rejects.toThrow("The end must be in the future");
    const { id, key } = await caller.apiKeys.create({ name: "Guest", expiresAt: new Date(Date.now() + DAY).toISOString() });
    expect(await ask(key, "/sites")).toBe(200);
    await db.update(apiKeys).set({ expiresAt: new Date(Date.now() - DAY) }).where(eq(apiKeys.id, id));
    expect(await ask(key, "/sites")).toBe(401);
  });

  it("a subscription is for one organisation, or for all of them if the platform says so", async () => {
    const platform = await as(boss);
    const hook = { name: "Desk", url: WHERE, events: ["alarm.raised", "alarm.raised"] as ("alarm.raised" | "alarm.resolved")[] };
    await expect(platform.webhooks.create(hook)).rejects.toMatchObject({ code: "BAD_REQUEST" });
    const all = await platform.webhooks.create({ ...hook, name: "All", orgId: null });
    const ofA = await platform.webhooks.create({ ...hook, name: "Of Sun", orgId: a.org });
    const own = await as(a.admin);
    // Nobody can make one for others by naming them.
    const ofB = await (await as(b.admin)).webhooks.create({ ...hook, name: "Of Wind", orgId: a.org }).catch((e: { code: string }) => e.code);
    expect(["FORBIDDEN", "BAD_REQUEST"]).toContain(ofB);

    expect((await platform.webhooks.list()).map((s) => [s.name, s.orgName, s.events])).toEqual([
      ["Of Sun", "Sun Ltd", ["alarm.raised"]],
      ["All", null, ["alarm.raised"]],
    ]);
    expect((await own.webhooks.list()).map((s) => s.name)).toEqual(["Of Sun"]);
    expect(JSON.stringify(await own.webhooks.list())).not.toContain(ofA.secret);

    // The one for everybody is not theirs to change, to aim elsewhere or to read.
    for (const attempt of [
      () => own.webhooks.update({ id: all.id, url: "https://elsewhere.example/" }),
      () => own.webhooks.rotateSecret({ id: all.id }),
      () => own.webhooks.remove({ id: all.id }),
    ]) {
      await expect(attempt()).rejects.toMatchObject({ code: "FORBIDDEN" });
    }
    await emit("alarm.raised", { alarmId: 1 }, a.org);
    expect((await platform.webhooks.deliveries({})).map((d) => d.subscriptionName).sort()).toEqual(["All", "Of Sun"]);
    expect((await own.webhooks.deliveries({})).map((d) => d.subscriptionName)).toEqual(["Of Sun"]);
    // What happens elsewhere is told to the one for everybody only.
    await emit("alarm.raised", { alarmId: 2 }, b.org);
    expect(await own.webhooks.deliveries({})).toHaveLength(1);
    expect(await platform.webhooks.deliveries({})).toHaveLength(3);
  });

  it("a subscription can be changed without losing its record", async () => {
    const own = await as(a.admin);
    const { id, secret } = await own.webhooks.create({ name: "Desk", url: WHERE, events: ["alarm.raised"] });
    await emit("alarm.raised", { alarmId: 1 }, a.org);
    await expect(own.webhooks.update({ id, url: "http://plain.example/" })).rejects.toMatchObject({ code: "BAD_REQUEST" });
    await own.webhooks.update({ id, name: "Front desk", events: ["alarm.resolved"] });
    expect(await own.webhooks.list()).toEqual([expect.objectContaining({ name: "Front desk", url: WHERE, events: ["alarm.resolved"], enabled: true })]);
    expect(await own.webhooks.deliveries({})).toHaveLength(1);
    expect((await own.webhooks.rotateSecret({ id })).secret).not.toBe(secret);
    await emit("alarm.raised", { alarmId: 2 }, a.org);
    expect(await own.webhooks.deliveries({})).toHaveLength(1);
    await own.webhooks.remove({ id });
    expect(await db.select().from(webhookDeliveries)).toEqual([]);
  });
});
