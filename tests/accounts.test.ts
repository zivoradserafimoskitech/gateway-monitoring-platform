// Who may be whom: sessions, organisations, invitations, single sign-on, and
// what one organisation's administrator can do to somebody of another. Against
// a real database and through the whole router.
import { and, desc, eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { auditLog, mfaBackupCodes, orgInvites, orgMemberships, orgs, passwordResets, sessions, sites, users } from "@db/schema";
import type { User } from "@db/schema";
import { createTestDatabase, MYSQL_TEST_URL } from "./helpers/database";
import { addApiKey, addOrg, addUser, as } from "./helpers/tenants";

let drop: () => Promise<void>;
let db: ReturnType<typeof import("../api/queries/connection").getDb>;
let auth: typeof import("../api/lib/auth");
let limits: typeof import("../api/auth/login-limits");
const PASSWORD = "Correct-Horse-1";

/** A browser: it keeps its cookies, and everything goes through the context
 *  that real requests get. */
function browser(ip = `198.51.100.${Math.floor(Math.random() * 250)}`) {
  const jar = new Map<string, string>();
  const headers = (extra: Record<string, string> = {}) => ({
    host: "cloud.test",
    "x-forwarded-proto": "https",
    "x-forwarded-for": ip,
    ...(jar.size > 0 ? { cookie: [...jar].map(([k, v]) => `${k}=${v}`).join("; ") } : {}),
    ...extra,
  });
  return {
    jar,
    async call(extra: Record<string, string> = {}) {
      const { createContext } = await import("../api/context");
      const { appRouter } = await import("../api/router");
      const resHeaders = new Headers();
      const req = new Request("https://cloud.test/api/trpc", { method: "POST", headers: headers(extra) });
      const caller = appRouter.createCaller(await createContext({ req, resHeaders }));
      // What a browser does with the answer.
      const settle = () => {
        for (const c of resHeaders.getSetCookie()) {
          const [, name, value] = /^([^=]+)=([^;]*)/.exec(c)!;
          // A partitioned cookie is another cookie: this jar has none.
          if (/; Partitioned/i.test(c)) continue;
          if (/Max-Age=0/i.test(c)) jar.delete(name);
          else jar.set(name, value);
        }
      };
      return { caller, resHeaders, settle };
    },
    async signIn(email: string, password = PASSWORD) {
      const { caller, resHeaders, settle } = await this.call();
      const result = await caller.auth.login({ email, password });
      settle();
      return { result, setCookie: resHeaders.getSetCookie() };
    },
    async api() {
      return (await this.call()).caller;
    },
  };
}

const withPassword = async (orgId: number | null, role: "admin" | "engineer" | "operator" | "viewer", over: Partial<User> = {}) =>
  addUser(db, orgId, role, { passwordHash: await auth.hashPassword(PASSWORD), ...over });

const lastEntry = async (procedure: string) =>
  (await db.select().from(auditLog).where(eq(auditLog.procedure, procedure)).orderBy(desc(auditLog.id)).limit(1))[0];

/** Signs in through an organisation's identity provider, the network left out. */
async function ssoSession(user: User, orgId: number | null) {
  const { signIn } = await import("../api/auth/sign-in");
  const { token } = await signIn(
    { req: new Request("https://cloud.test/"), ip: null },
    user,
    { procedure: "auth.sso", viaSso: true, limitedToOrgId: orgId },
  );
  auth.evictUserCache();
  return token;
}

describe.skipIf(!MYSQL_TEST_URL)("accounts", () => {
  beforeAll(async () => {
    vi.stubEnv("MFA_ENCRYPTION_KEY", "ab".repeat(32));
    vi.stubEnv("PUBLIC_URL", "https://cloud.test");
    vi.stubEnv("EMAIL_TRANSPORT", "log");
    ({ drop } = await createTestDatabase("accounts"));
    db = (await import("../api/queries/connection")).getDb();
    auth = await import("../api/lib/auth");
    limits = await import("../api/auth/login-limits");
    limits.pace.delayStepMs = 1;
  }, 60_000);
  afterAll(async () => {
    vi.unstubAllEnvs();
    await drop();
  });
  beforeEach(() => {
    limits.loginAttempts.clear();
  });

  describe("an account of another organisation", () => {
    it("is not joined by an invitation its owner never accepted", async () => {
      // The way in that was open: invite somebody else's user, accept it for
      // them (whoever invites has the link), then sign in as them through an
      // identity provider of one's own.
      const { mayLinkAccount } = await import("../api/auth/oidc");
      const mine = await addOrg(db);
      const theirs = await addOrg(db);
      const boss = await as(await addUser(db, mine, "admin"));
      const victim = await withPassword(theirs, "admin");
      const { link } = await boss.people.invite({ email: victim.email, role: "viewer" });
      const token = link.split("#")[1];

      await expect((await as(null)).people.acceptInvite({ token })).rejects.toThrow(/Sign in as/);
      await expect((await as(await addUser(db, mine, "admin"))).people.acceptInvite({ token })).rejects.toThrow(/Sign in as/);
      await expect((await as(null)).people.acceptInvite({ token, name: "x", password: "Another-Pass-1" })).rejects.toThrow(/Sign in as/);
      const memberOf = async () =>
        (await db.select({ orgId: orgMemberships.orgId }).from(orgMemberships).where(eq(orgMemberships.userId, victim.id))).map((m) => m.orgId);
      expect(await memberOf()).toEqual([theirs]);
      expect(mayLinkAccount(mine, { isSuperadmin: false, disabled: false, orgIds: await memberOf() }).ok).toBe(false);

      // They say yes themselves, once.
      const them = browser();
      await them.signIn(victim.email);
      expect(await (await them.api()).people.acceptInvite({ token })).toEqual({ email: victim.email, existingAccount: true });
      expect((await memberOf()).sort()).toEqual([mine, theirs].sort());
      await expect((await them.api()).people.acceptInvite({ token })).rejects.toThrow(/accepted/);
      const [row] = await db.select().from(users).where(eq(users.id, victim.id));
      expect(row.orgId).toBe(theirs); // where they start is still home
    });

    it("signed in by one organisation's provider is somebody only there", async () => {
      const a = await addOrg(db);
      const b = await addOrg(db);
      const both = await withPassword(b, "admin");
      await db.insert(orgMemberships).values({ userId: both.id, orgId: a, role: "viewer" });
      const site = (await db.insert(sites).values({ name: "B site", orgId: b }).$returningId())[0].id;

      const token = await ssoSession(both, a);
      const at = async () => {
        const b1 = browser();
        b1.jar.set("et_session", token);
        return b1.api();
      };
      const me = (await (await at()).auth.me()).user!;
      expect(me).toMatchObject({ orgId: a, role: "viewer", limited: true, platformAdmin: false });
      expect((await (await at()).sites.list()).map((s) => s.id)).not.toContain(site);
      expect((await (await at()).orgs.myOrgs()).orgs.map((o) => o.orgId)).toEqual([a]);
      await expect((await at()).orgs.switchOrg({ orgId: b })).rejects.toThrow(/not found/i);
      // Nor does it say yes for them to anybody else.
      const c = await addOrg(db);
      const { link } = await (await as(await addUser(db, c, "admin"))).people.invite({ email: both.email });
      await expect((await at()).people.acceptInvite({ token: link.split("#")[1] })).rejects.toThrow(/Sign in as/);

      // Out of that organisation, the session is worth nothing.
      await (await as(await addUser(db, a, "admin"))).people.remove({ userId: both.id });
      auth.evictUserCache();
      expect((await (await at()).auth.me()).user).toBeNull();
    });

    it("a platform administrator is not one in a session some organisation vouched for", async () => {
      const a = await addOrg(db);
      const boss = await addUser(db, a, "admin", { isSuperadmin: true });
      const token = await ssoSession(boss, a);
      const user = await auth.userForToken(token);
      expect(user).toMatchObject({ isSuperadmin: false, platformAdmin: false, orgId: a });
    });

    it("keeps its password and its second factor whatever another administrator wants", async () => {
      const a = await addOrg(db);
      const b = await addOrg(db);
      const adminA = await as(await addUser(db, a, "admin"));
      const both = await addUser(db, a, "operator");
      const onlyHere = await withPassword(a, "operator");
      await db.insert(orgMemberships).values({ userId: both.id, orgId: b, role: "admin" });

      for (const attempt of [
        () => adminA.people.resetPassword({ userId: both.id, password: "Mine-Now-123" }),
        () => adminA.people.resetMfa({ userId: both.id }),
        () => adminA.people.setDisabled({ userId: both.id, disabled: true }),
      ]) {
        await expect(attempt()).rejects.toThrow(/another organization/);
      }
      // Their place in this organisation is this administrator's business.
      await adminA.people.setRole({ userId: both.id, role: "viewer" });
      const people = await adminA.people.list();
      expect(people.find((p) => p.id === both.id)).toMatchObject({ managed: false, memberships: [{ orgId: a, role: "viewer" }] });
      expect(people.find((p) => p.id === onlyHere.id)!.managed).toBe(true);
      // Somebody of B alone does not exist here.
      const stranger = await addUser(db, b, "viewer");
      await expect(adminA.people.resetPassword({ userId: stranger.id, password: "Mine-Now-123" })).rejects.toThrow(/no such person/);
      await expect(adminA.people.setRole({ userId: stranger.id, role: "admin" })).rejects.toThrow(/no such person/);
      await expect(adminA.people.setRole({ userId: onlyHere.id, orgId: b, role: "admin" })).rejects.toThrow(/own organization/);
    });

    it("of a platform administrator is out of reach, also while they look at the organisation", async () => {
      const a = await addOrg(db);
      const home = await addOrg(db);
      const boss = await withPassword(home, "admin", { isSuperadmin: true });
      await db.insert(orgMemberships).values({ userId: boss.id, orgId: a, role: "viewer" });
      const adminA = await as(await addUser(db, a, "admin"));

      const b = browser();
      await b.signIn(boss.email);
      expect((await (await b.api()).orgs.myOrgs()).activeOrgId).toBeNull();
      await (await b.api()).orgs.switchOrg({ orgId: a });
      expect((await (await b.api()).auth.me()).user).toMatchObject({ orgId: a, role: "admin", isSuperadmin: false, platformAdmin: true });
      const [row] = await db.select().from(users).where(eq(users.id, boss.id));
      expect(row).toMatchObject({ orgId: home, role: "admin" });

      for (const attempt of [
        () => adminA.people.resetPassword({ userId: boss.id, password: "Mine-Now-123" }),
        () => adminA.people.setDisabled({ userId: boss.id, disabled: true }),
        () => adminA.people.setRole({ userId: boss.id, role: "viewer" }),
      ]) {
        await expect(attempt()).rejects.toThrow(/platform administrator/);
      }
    });
  });

  describe("the organisation somebody acts in", () => {
    it("belongs to the session: another window stays where it was", async () => {
      const a = await addOrg(db);
      const b = await addOrg(db);
      const person = await withPassword(a, "admin");
      await db.insert(orgMemberships).values({ userId: person.id, orgId: b, role: "viewer" });
      const one = browser();
      const two = browser();
      await one.signIn(person.email);
      await two.signIn(person.email);
      await (await one.api()).orgs.switchOrg({ orgId: b });
      expect((await (await one.api()).auth.me()).user).toMatchObject({ orgId: b, role: "viewer" });
      expect((await (await two.api()).auth.me()).user).toMatchObject({ orgId: a, role: "admin" });
      await expect((await one.api()).people.list()).rejects.toThrow(/needs the role admin/);
      const nowhere = await addOrg(db);
      await expect((await one.api()).orgs.switchOrg({ orgId: nowhere })).rejects.toThrow(/not found/i);
      await expect((await one.api()).orgs.switchOrg({ orgId: null })).rejects.toThrow(/not found/i);
    });

    it("shows a platform administrator that organisation and nothing else", async () => {
      const a = await addOrg(db);
      const b = await addOrg(db);
      await db.insert(sites).values([
        { name: "in A", orgId: a },
        { name: "in B", orgId: b },
      ]);
      const boss = await addUser(db, a, "admin", { isSuperadmin: true });
      const names = async (session: object) => (await (await as(boss, session)).sites.list()).map((s) => s.name);
      expect(await names({})).toEqual(expect.arrayContaining(["in A", "in B"]));
      expect(await names({ actingOrgId: b })).toEqual(["in B"]);
    });

    it("is another one of theirs once they are out of it, and none when there is none", async () => {
      const a = await addOrg(db);
      const b = await addOrg(db);
      const person = await withPassword(a, "operator");
      await db.insert(orgMemberships).values({ userId: person.id, orgId: b, role: "viewer" });
      const w = browser();
      await w.signIn(person.email);
      await (await as(await addUser(db, a, "admin"))).people.remove({ userId: person.id });
      expect((await (await w.api()).auth.me()).user).toMatchObject({ orgId: b, role: "viewer" });
      await (await as(await addUser(db, b, "admin"))).people.remove({ userId: person.id });
      expect((await (await w.api()).auth.me()).user).toMatchObject({ orgId: null, role: "viewer" });
      expect(await (await w.api()).sites.list()).toEqual([]);
      // Still theirs to be invited with.
      const c = await addOrg(db);
      const { link } = await (await as(await addUser(db, c, "admin"))).people.invite({ email: person.email, role: "engineer" });
      await (await w.api()).people.acceptInvite({ token: link.split("#")[1] });
      expect((await (await w.api()).auth.me()).user).toMatchObject({ orgId: c, role: "engineer" });
    });

    it("keeps an administrator", async () => {
      const a = await addOrg(db);
      const only = await addUser(db, a, "admin");
      const off = await addUser(db, a, "admin", { disabled: 1 });
      const me = await as(only);
      await expect(me.people.setRole({ userId: only.id, role: "viewer" })).rejects.toThrow(/without one/);
      await expect(me.people.remove({ userId: only.id })).rejects.toThrow(/yourself/);
      await me.people.setDisabled({ userId: off.id, disabled: false });
      await me.people.setRole({ userId: only.id, role: "viewer" });
    });
  });

  describe("roles", () => {
    it("an operator runs the plant, an engineer sets it up, an admin looks after people", async () => {
      const a = await addOrg(db);
      const can = async (role: "admin" | "engineer" | "operator" | "viewer") => {
        const me = await as(await addUser(db, a, role));
        const allowed = async (attempt: () => Promise<unknown>) =>
          attempt().then(
            () => true,
            (e: { code?: string }) => e.code !== "FORBIDDEN",
          );
        return [
          await allowed(() => me.sites.list()),
          await allowed(() => me.alarms.acknowledge({ id: 999_999 })),
          await allowed(() => me.sites.create({ name: `by ${role}` })),
          await allowed(() => me.people.list()),
          await allowed(() => me.orgs.create({ name: `by ${role}` })),
        ];
      };
      expect(await can("viewer")).toEqual([true, false, false, false, false]);
      expect(await can("operator")).toEqual([true, true, false, false, false]);
      expect(await can("engineer")).toEqual([true, true, true, false, false]);
      expect((await can("admin")).slice(0, 4)).toEqual([true, true, true, true]);
      await expect((await as(await addUser(db, a, "admin"))).orgs.create({ name: "x" })).rejects.toThrow(/platform administrator/);
    });

    it("an engineer is an operator to the version before", async () => {
      const a = await addOrg(db);
      const boss = await as(await addUser(db, a, "admin"));
      const { id } = await boss.people.create({ email: `eng-${a}@test.invalid`, name: "E", password: "Temporary-1", role: "engineer" });
      const role = async () => (await db.select({ role: users.role }).from(users).where(eq(users.id, id)))[0].role;
      expect(await role()).toBe("operator");
      await boss.people.setRole({ userId: id, role: "admin" });
      expect(await role()).toBe("admin");
    });
  });

  describe("passwords", () => {
    it("somebody else's choice lasts until the first sign-in", async () => {
      const a = await addOrg(db);
      const boss = await as(await addUser(db, a, "admin"));
      const email = `new-${a}@test.invalid`;
      await boss.people.create({ email, name: "New", password: PASSWORD, role: "engineer" });
      await expect(boss.people.create({ email, name: "Again", password: PASSWORD })).rejects.toThrow(/already has an account/);
      const w = browser();
      await w.signIn(email);
      expect((await (await w.api()).auth.me()).user!.pending).toBe("password");
      await expect((await w.api()).sites.list()).rejects.toThrow(/new password/);
      await expect((await w.api()).auth.changePassword({ currentPassword: PASSWORD, newPassword: PASSWORD })).rejects.toThrow(/not used/);
      await (await w.api()).auth.changePassword({ currentPassword: PASSWORD, newPassword: "My-Own-Choice-1" });
      expect(await (await w.api()).sites.list()).toEqual([]);
    });

    it("are in no record, whoever changes them and whether or not it works", async () => {
      const a = await addOrg(db);
      const boss = await as(await addUser(db, a, "admin"));
      const person = await withPassword(a, "operator");
      const w = browser();
      await w.signIn(person.email);
      const me = await w.api();
      await me.auth.changePassword({ currentPassword: "Wrong-Guess-9", newPassword: "Never-Mind-9" }).catch(() => {});
      await me.auth.changePassword({ currentPassword: PASSWORD, newPassword: "Brand-New-Pass-9" });
      await boss.people.resetPassword({ userId: person.id, password: "From-The-Boss-9" });
      const all = JSON.stringify(await db.select().from(auditLog).where(eq(auditLog.orgId, a)));
      expect(all).toContain("auth.changePassword");
      expect(all).toContain("people.resetPassword");
      for (const secret of [PASSWORD, "Wrong-Guess-9", "Never-Mind-9", "Brand-New-Pass-9", "From-The-Boss-9"]) expect(all).not.toContain(secret);
    });

    it("a reset ends every session, and so does switching the account off", async () => {
      const a = await addOrg(db);
      const boss = await as(await addUser(db, a, "admin"));
      const person = await withPassword(a, "operator");
      const w = browser();
      await w.signIn(person.email);
      await boss.people.resetPassword({ userId: person.id, password: "From-The-Boss-9" });
      expect((await (await w.api()).auth.me()).user).toBeNull();
      await w.signIn(person.email, "From-The-Boss-9");
      await boss.people.setDisabled({ userId: person.id, disabled: true });
      expect((await (await w.api()).auth.me()).user).toBeNull();
      expect(await db.select().from(sessions).where(eq(sessions.userId, person.id))).toEqual([]);
      await expect(browser().signIn(person.email, "From-The-Boss-9")).rejects.toThrow(/disabled/);
    });

    it("a forgotten one is replaced through a mailed link, once", async () => {
      const a = await addOrg(db);
      const person = await withPassword(a, "operator");
      const mails: string[] = [];
      const log = console.log;
      console.log = (line: unknown) => void mails.push(String(line));
      try {
        const nobody = await as(null);
        expect(await nobody.auth.requestPasswordReset({ email: "nobody@nowhere.test" })).toEqual({ ok: true });
        expect(await nobody.auth.requestPasswordReset({ email: person.email })).toEqual({ ok: true });
        await expect.poll(() => mails.filter((m) => m.includes("/reset#")).length).toBe(1);
      } finally {
        console.log = log;
      }
      expect(mails.filter((m) => m.includes("nowhere.test"))).toEqual([]);
      const token = /https:\/\/cloud\.test\/reset#([0-9a-f]{64})/.exec(mails.join("\n"))![1];
      expect(JSON.stringify(await db.select().from(passwordResets))).not.toContain(token);
      const w = browser();
      await w.signIn(person.email);
      const nobody = await as(null);
      await nobody.auth.resetPassword({ token, password: "Through-The-Mail-1" });
      expect((await (await w.api()).auth.me()).user).toBeNull();
      await expect(nobody.auth.resetPassword({ token, password: "Through-The-Mail-2" })).rejects.toThrow(/expired or was already used/);
      await w.signIn(person.email, "Through-The-Mail-1");
    });
  });

  describe("signing in", () => {
    it("is on the record, whether it worked or not", async () => {
      const a = await addOrg(db);
      const person = await withPassword(a, "viewer");
      const w = browser("203.0.113.77");
      await expect(w.signIn(person.email, "not this one")).rejects.toThrow(/Invalid/);
      expect(await lastEntry("auth.login")).toMatchObject({ userId: person.id, orgId: a, summary: "FAILED: wrong password", ip: "203.0.113.77" });
      await expect(w.signIn("nobody@nowhere.test")).rejects.toThrow(/Invalid/);
      expect(await lastEntry("auth.login")).toMatchObject({ userId: null, orgId: null, email: "nobody@nowhere.test", summary: "FAILED: no such account" });
      limits.loginAttempts.clear();
      await w.signIn(person.email);
      expect(await lastEntry("auth.login")).toMatchObject({ userId: person.id, orgId: a, summary: "OK" });
      const boss = await as(await addUser(db, a, "admin"));
      const seen = await boss.audit.list({ search: person.email });
      expect(seen.map((e) => e.summary)).toEqual(["OK", "FAILED: wrong password"]);
      expect((await boss.audit.list({ search: person.email, failedOnly: true })).length).toBe(1);
      expect(await boss.audit.list({ search: "nowhere.test" })).toEqual([]); // the platform's
      const [first] = seen;
      expect((await boss.audit.list({ search: person.email, cursor: first.id })).map((e) => e.summary)).toEqual(["FAILED: wrong password"]);
    });

    it("hands the token to scripts only where cookies do not work", async () => {
      const person = await withPassword(await addOrg(db), "viewer");
      const { result, setCookie } = await browser().signIn(person.email);
      expect(result).toEqual({ mfaRequired: false, token: null });
      const session = setCookie.find((c) => c.startsWith("et_session=") && !c.includes("Max-Age=0"))!;
      expect(session).toMatch(/HttpOnly/);
      expect(session).toMatch(/SameSite=Lax/);
      expect(session).toMatch(/Secure/);
      const inFrame = await (await browser().call()).caller.auth.login({ email: person.email, password: PASSWORD, embedded: true });
      expect(inFrame).toMatchObject({ mfaRequired: false, token: expect.stringMatching(/^[0-9a-f]{64}$/) });
    });

    it("does not count for what another site's page asks for", async () => {
      const person = await withPassword(await addOrg(db), "admin");
      const w = browser();
      await w.signIn(person.email);
      const asked = async (origin: string) => (await (await w.call({ origin })).caller.auth.me()).user?.id ?? null;
      expect(await asked("https://cloud.test")).toBe(person.id);
      expect(await asked("https://evil.test")).toBeNull();
      expect(await asked("https://cloud.test.evil.test")).toBeNull();
      expect(await asked("null")).toBeNull();
    });

    it("counts wrong second-factor codes against the account", async () => {
      const { generateTotpSecret, encryptSecret } = await import("../api/lib/totp");
      const person = await withPassword(await addOrg(db), "operator", { totpEnabled: 1, totpSecretEnc: encryptSecret(generateTotpSecret()) });
      // Somebody who has the password: a new challenge after every few guesses.
      let refused = "";
      for (let i = 0; i < 8 && !refused; i++) {
        try {
          const { caller } = await browser(`192.0.2.${i}`).call();
          const r = await caller.auth.login({ email: person.email, password: PASSWORD });
          if (!r.mfaRequired) throw new Error("no second factor asked for");
          await caller.auth.loginMfa({ pendingToken: r.pendingToken, code: "000000" }).catch((e: Error) => {
            if (/Too many attempts/.test(e.message)) refused = "code";
          });
        } catch (e) {
          if (!/Too many attempts/.test((e as Error).message)) throw e;
          refused = "password";
        }
      }
      expect(refused).not.toBe("");
    });
  });

  it("a session that is over is thrown away by the next sign-in", async () => {
    const person = await withPassword(await addOrg(db), "viewer");
    const [old, open] = [browser(), browser()];
    await old.signIn(person.email);
    await open.signIn(person.email);
    const mine = () => db.select().from(sessions).where(eq(sessions.userId, person.id)).orderBy(sessions.id);
    const [first, second] = await mine();
    await db.update(sessions).set({ expiresAt: new Date(Date.now() - 1000) }).where(eq(sessions.id, first.id));
    auth.evictUserCache();
    await expect((await old.api()).sites.list()).rejects.toMatchObject({ code: "UNAUTHORIZED" });
    await auth.pruneExpiredSessions();
    expect((await mine()).map((x) => x.id)).toEqual([second.id]);
    expect(await (await open.api()).sites.list()).toEqual([]);
  });

  describe("many tries in one request", () => {
    // tRPC runs the calls of a batch at the same time, in one context.
    const tries = async <T>(n: number, one: (caller: Awaited<ReturnType<ReturnType<typeof browser>["call"]>>["caller"]) => Promise<T>) => {
      const { caller } = await browser().call();
      return Promise.allSettled(Array.from({ length: n }, () => one(caller)));
    };
    const reasons = (all: PromiseSettledResult<unknown>[]) => all.map((r) => (r.status === "rejected" ? (r.reason as Error).message : "in"));

    it("are no more than one after the other", async () => {
      const person = await withPassword(await addOrg(db), "operator");
      const said = reasons(await tries(40, (c) => c.auth.login({ email: person.email, password: `guess ${Math.random()}` })));
      expect(said.filter((s) => /Invalid email or password/.test(s))).toHaveLength(6);
      expect(said.filter((s) => /Too many attempts/.test(s))).toHaveLength(34);
    });

    it("count inside an open session too", async () => {
      const person = await withPassword(await addOrg(db), "operator");
      const w = browser();
      await w.signIn(person.email);
      const me = await w.api();
      const said = reasons(
        await Promise.allSettled(Array.from({ length: 20 }, (_, i) => me.auth.changePassword({ currentPassword: `guess ${i}`, newPassword: "Something-New-1" }))),
      );
      expect(said.filter((s) => /current password is wrong/.test(s))).toHaveLength(6);
      expect(said.filter((s) => /Too many attempts/.test(s))).toHaveLength(14);
    });

    it("use a code once, from the app or from the paper", async () => {
      const { encryptSecret, generateBackupCodes, generateTotpCode, generateTotpSecret } = await import("../api/lib/totp");
      const secret = generateTotpSecret();
      const person = await withPassword(await addOrg(db), "operator", { totpEnabled: 1, totpSecretEnc: encryptSecret(secret) });
      const { raw, hashes } = generateBackupCodes();
      await db.insert(mfaBackupCodes).values(hashes.map((codeHash) => ({ userId: person.id, codeHash })));
      for (const code of [await generateTotpCode(secret), raw[0]]) {
        const { caller } = await browser().call();
        const waiting = await Promise.all([1, 2, 3].map(() => caller.auth.login({ email: person.email, password: PASSWORD })));
        const said = await Promise.allSettled(waiting.map((w) => caller.auth.loginMfa({ pendingToken: w.mfaRequired ? w.pendingToken : "", code })));
        expect(reasons(said).filter((s) => s === "in")).toHaveLength(1);
      }
    });
  });

  describe("the second factor", () => {
    it("is set up with the password, and not over one that works", async () => {
      const { generateTotpCode } = await import("../api/lib/totp");
      const person = await withPassword(await addOrg(db), "operator");
      const w = browser();
      await w.signIn(person.email);
      await expect((await w.api()).auth.mfaSetupBegin({ password: "a guess" })).rejects.toThrow(/password is wrong/);
      const { secret } = await (await w.api()).auth.mfaSetupBegin({ password: PASSWORD });
      const { backupCodes } = await (await w.api()).auth.mfaSetupConfirm({ code: await generateTotpCode(secret) });
      expect(backupCodes).toHaveLength(8);
      // An open session used to be enough to replace the secret, which locked
      // the owner out from that moment on.
      await expect((await w.api()).auth.mfaSetupBegin({ password: PASSWORD })).rejects.toThrow(/already on/);
      const { caller } = await browser().call();
      const r = await caller.auth.login({ email: person.email, password: PASSWORD });
      expect(r.mfaRequired).toBe(true);
      if (r.mfaRequired) expect(await caller.auth.loginMfa({ pendingToken: r.pendingToken, code: backupCodes[0] })).toMatchObject({ mfaRequired: false });
      expect((await lastEntry("auth.loginMfa")).summary).toBe("OK: backup code, 7 left");
      // A lost phone.
      const [{ orgId }] = await db.select({ orgId: orgMemberships.orgId }).from(orgMemberships).where(eq(orgMemberships.userId, person.id));
      await (await as(await addUser(db, orgId, "admin"))).people.resetMfa({ userId: person.id });
      expect((await browser().signIn(person.email)).result.mfaRequired).toBe(false);
    });

    it("is asked of everybody where the organisation wants it, but not of who came through its provider", async () => {
      const a = await addOrg(db);
      const boss = await withPassword(a, "admin");
      const person = await withPassword(a, "operator");
      const w = browser();
      await w.signIn(boss.email);
      await (await w.api()).orgs.setRequireMfa({ required: true });
      expect((await db.select().from(orgs).where(eq(orgs.id, a)))[0].requireMfa).toBe(true);
      expect((await (await w.api()).auth.me()).user!.pending).toBe("mfa");
      const p = browser();
      await p.signIn(person.email);
      await expect((await p.api()).sites.list()).rejects.toThrow(/two-factor/);
      expect(await (await p.api()).auth.mfaStatus()).toMatchObject({ enabled: false, required: true });
      expect((await auth.userForToken(await ssoSession(person, a)))!.pending).toBeNull();
    });
  });

  describe("invitations", () => {
    it("make an account for somebody new, in the organisation and role they name", async () => {
      const a = await addOrg(db, "The Plant");
      const boss = await as(await addUser(db, a, "admin"));
      const email = `invited-${a}@test.invalid`;
      const { link, id } = await boss.people.invite({ email: email.toUpperCase(), role: "engineer" });
      expect(link).toMatch(/^https:\/\/cloud\.test\/invite#[0-9a-f]{64}$/);
      const token = link.split("#")[1];
      const visitor = await as(null);
      expect(await visitor.people.inviteInfo({ token })).toEqual({
        email,
        role: "engineer",
        orgName: "The Plant",
        state: "usable",
        existingAccount: false,
      });
      await expect(visitor.people.acceptInvite({ token })).rejects.toThrow(/name and password/);
      // Clicked twice at once: one account.
      const twice = await Promise.allSettled([1, 2].map(() => visitor.people.acceptInvite({ token, name: "Invited", password: PASSWORD })));
      expect(twice.filter((r) => r.status === "fulfilled")).toHaveLength(1);
      const w = browser();
      await w.signIn(email);
      expect((await (await w.api()).auth.me()).user).toMatchObject({ orgId: a, role: "engineer", pending: null });
      expect((await boss.people.invites()).find((i) => i.id === id)!.state).toBe("accepted");
      await expect(boss.people.invite({ email })).rejects.toThrow(/already belongs/);
      expect(JSON.stringify(await db.select().from(orgInvites).where(eq(orgInvites.id, id)))).not.toContain(token);
    });

    it("of another organisation cannot be taken back, or seen", async () => {
      const a = await addOrg(db);
      const b = await addOrg(db);
      const { id } = await (await as(await addUser(db, a, "admin"))).people.invite({ email: "x@test.invalid" });
      const other = await as(await addUser(db, b, "admin"));
      expect(await other.people.invites()).toEqual([]);
      await expect(other.people.revokeInvite({ id })).rejects.toThrow(/not found/);
      await expect(other.people.invite({ email: "y@test.invalid", orgId: a })).rejects.toThrow(/own organization/);
    });
  });

  describe("the record", () => {
    it("holds what platform administrators do, and tells the organisation it concerns", async () => {
      const a = await addOrg(db);
      const home = await addOrg(db);
      const boss = await as(await addUser(db, home, "admin", { isSuperadmin: true }));
      const person = await addUser(db, a, "viewer");
      await boss.people.setRole({ userId: person.id, orgId: a, role: "operator" });
      await boss.orgs.create({ name: `Customer ${a}` });
      const readBy = async (orgId: number) => (await (await as(await addUser(db, orgId, "admin"))).audit.list({})).map((e) => `${e.procedure} ${e.summary}`);
      expect(await readBy(a)).toEqual([expect.stringContaining(`people.setRole ${person.email}: viewer → operator`)]);
      expect(await readBy(home)).toEqual([]); // which customers there are is not theirs to know
      const everything = await boss.audit.list({ search: "orgs.create" });
      expect(everything[0].summary).toContain(`Customer ${a}`);
    });

    it("holds what a key did through the REST API, by the name of the key", async () => {
      const a = await addOrg(db);
      const { addGateway, addMeter, addProfile, addSite } = await import("./helpers/plant");
      await addProfile(db, "REST-BESS", { deviceType: "bess" });
      const gateway = await addGateway(db, "json", await addSite(db, "Europe/Skopje", a), a);
      const device = await addMeter(db, gateway, "REST-BESS", { deviceType: "bess" });
      const { restV1 } = await import("../api/rest/v1");
      const put = (key: string) =>
        restV1.request(`/devices/${device.id}/ems-plan`, {
          method: "PUT",
          headers: { authorization: `Bearer ${key}`, "content-type": "application/json", "x-forwarded-for": "198.51.100.77" },
          body: "{}",
        });
      expect((await put(await addApiKey(db, a, ["read", "control", "ems:write"]))).status).toBe(400);
      expect((await put(await addApiKey(db, a, ["read"]))).status).toBe(403);
      const entries = await db.select().from(auditLog).where(eq(auditLog.orgId, a)).orderBy(auditLog.id);
      expect(entries.map((e) => [e.email, e.summary?.split(/[:(]/)[0], e.ip])).toEqual([
        [expect.stringMatching(/^API: key /), "FAILED", "198.51.100.77"],
        [expect.stringMatching(/^API: key /), "DENIED", "198.51.100.77"],
      ]);
    });

    it("holds what was refused", async () => {
      const a = await addOrg(db);
      const viewer = await addUser(db, a, "viewer");
      await expect((await as(viewer)).people.setRole({ userId: viewer.id, role: "admin" })).rejects.toThrow(/needs the role admin/);
      const [entry] = await db.select().from(auditLog).where(and(eq(auditLog.userId, viewer.id), eq(auditLog.procedure, "people.setRole")));
      expect(entry.summary).toMatch(/^DENIED\(FORBIDDEN\)/);
    });
  });
});
