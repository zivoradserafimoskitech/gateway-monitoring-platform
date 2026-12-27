// audit wave4 (Task 2): dual-counter login lockout.
// The old `${email}|${ip}` counter let credential spraying (one host, many
// accounts) and distributed guessing (one account, many hosts) through —
// every pair was distinct, so no counter ever reached 5. Now a failure is
// recorded against BOTH `id:<email>` and `ip:<ip>`, and a login is rejected
// when EITHER key is locked. These tests pin the three attack scenarios plus
// the map bound.
import { afterAll, describe, it, expect, beforeEach } from "vitest";
import { TRPCError } from "@trpc/server";
import {
  ADDRESS_MAX_FAILURES,
  attempt,
  attemptKeys,
  clearLoginFailures,
  deviceCookieHeader,
  isKnownDevice,
  LOGIN_ATTEMPTS_MAX,
  loginAttempts,
  loginThrottle,
  pace,
  recordLoginFailure,
} from "./login-limits";

const fail = (email: string, ip: string, known = false) => recordLoginFailure(attemptKeys(email, ip, known));

async function expectLocked(email: string, ip: string): Promise<void> {
  try {
    await loginThrottle(attemptKeys(email, ip));
    expect.unreachable(`expected ${email}@${ip} to be locked out`);
  } catch (e) {
    expect(e).toBeInstanceOf(TRPCError);
    expect((e as TRPCError).code).toBe("TOO_MANY_REQUESTS");
  }
}

async function expectAllowed(email: string, ip: string, known = false): Promise<void> {
  await loginThrottle(attemptKeys(email, ip, known)); // resolves (no lockout)
}

beforeEach(() => {
  loginAttempts.clear();
  pace.delayStepMs = 1;
});

describe("attemptKeys", () => {
  it("builds identity + ip keys, lowercasing the email", () => {
    expect(attemptKeys("Alice@Example.com", "10.0.0.1")).toEqual(["id:alice@example.com", "ip:10.0.0.1"]);
  });

  it("does not hold everybody whose address is unknown against each other", () => {
    expect(attemptKeys("a@x.test", null)).toEqual(["id:a@x.test"]);
  });

  it("does not hold the address against a browser that knows the account", () => {
    expect(attemptKeys("a@x.test", "10.0.0.1", true)).toEqual(["known:a@x.test"]);
  });
});

describe("dual-counter lockout", () => {
  it("credential spray: many accounts from one IP lock the IP", async () => {
    const ip = "203.0.113.9";
    // Two failures for each account, far below what locks one.
    const accounts = Array.from({ length: ADDRESS_MAX_FAILURES / 2 }, (_, i) => `a${i}@x.test`);
    for (const email of accounts) {
      fail(email, ip);
      fail(email, ip);
    }
    await expectAllowed("another@x.test", ip); // an office on a Monday morning
    fail(accounts[0], ip);
    expect(loginAttempts.get(`ip:${ip}`)!.lockedUntil).toBeGreaterThan(Date.now());
    // ...so another account from the same host is rejected before any DB work.
    await expectLocked("another@x.test", ip);
    // The sprayed accounts themselves are not locked from a clean host, and
    // not in the browser their owner always uses.
    const idRec = loginAttempts.get(`id:${accounts[1]}`)!;
    expect(idRec.failures).toHaveLength(2);
    expect(idRec.lockedUntil).toBeLessThanOrEqual(Date.now());
    await expectAllowed(accounts[1], ip, true);
  });

  it("distributed guessing: one account from three IPs locks the identity", async () => {
    const email = "victim@x.test";
    // 6 failures from 3 distinct source IPs — no old-style pair repeats enough.
    for (const ip of ["198.51.100.1", "198.51.100.2", "198.51.100.3"]) {
      fail(email, ip);
      fail(email, ip);
    }
    expect(loginAttempts.get(`id:${email}`)!.lockedUntil).toBeGreaterThan(Date.now());
    // A brand-new source IP does not help the attacker.
    await expectLocked(email, "198.51.100.4");
    // Each individual IP only saw 2 failures — not locked for other users.
    const ipRec = loginAttempts.get("ip:198.51.100.1")!;
    expect(ipRec.failures).toHaveLength(2);
    expect(ipRec.lockedUntil).toBeLessThanOrEqual(Date.now());
  });

  it("an unrelated user on an unrelated host stays unaffected", async () => {
    const attackerIp = "192.0.2.66";
    for (let i = 0; i < 6; i++) fail("target@x.test", attackerIp);
    await expectLocked("target@x.test", attackerIp);
    // Neither the identity nor the IP key of the innocent user was touched:
    // no lockout, no failure count, no delay.
    await expectAllowed("innocent@x.test", "203.0.113.200");
    expect(loginAttempts.has("id:innocent@x.test")).toBe(false);
    expect(loginAttempts.has("ip:203.0.113.200")).toBe(false);
  });

  it("a sign-in clears the count of the account and not of the address", async () => {
    // Somebody with an account of their own could otherwise sign in to it after
    // every five guesses at the others.
    for (let i = 0; i < 3; i++) fail("mine@x.test", "203.0.113.5");
    await clearLoginFailures(attemptKeys("mine@x.test", "203.0.113.5"));
    expect(loginAttempts.has("id:mine@x.test")).toBe(false);
    expect(loginAttempts.get("ip:203.0.113.5")!.failures).toHaveLength(3);
  });

  it("nobody can lock an operator out of the browser they always use", async () => {
    for (let i = 0; i < 6; i++) fail("operator@x.test", `192.0.2.${i}`);
    await expectLocked("operator@x.test", "203.0.113.7");
    await expectAllowed("operator@x.test", "203.0.113.7", true);
    // Not a way to guess for ever, either.
    for (let i = 0; i < 6; i++) fail("operator@x.test", `198.51.100.${i}`, true);
    await expect(loginThrottle(attemptKeys("operator@x.test", null, true))).rejects.toThrow(/Too many/);
  });
});

describe("tries made at the same time", () => {
  const all = async (tries: Array<Promise<unknown>>) =>
    (await Promise.allSettled(tries)).map((r) => (r.status === "rejected" ? "refused" : r.value === null ? "wrong" : "right"));

  it("are checked one by one for an account: a request can carry hundreds", async () => {
    let atOnce = 0;
    let most = 0;
    const guess = () =>
      attempt(attemptKeys("victim@x.test", "192.0.2.9"), async () => {
        most = Math.max(most, ++atOnce);
        await new Promise((r) => setTimeout(r, 1));
        atOnce--;
        return null;
      });
    const said = await all(Array.from({ length: 200 }, guess));
    expect(most).toBe(1);
    expect(said.filter((s) => s === "wrong")).toHaveLength(6);
    expect(said.filter((s) => s === "refused")).toHaveLength(194);
  });

  it("and for an address, whichever accounts they are for", async () => {
    const said = await all(Array.from({ length: 200 }, (_, i) => attempt(attemptKeys(`a${i}@x.test`, "192.0.2.10"), async () => null)));
    expect(said.filter((s) => s === "wrong")).toHaveLength(ADDRESS_MAX_FAILURES + 1);
  });

  it("right ones do not stand in each other's way", async () => {
    const said = await all(Array.from({ length: 50 }, (_, i) => attempt(attemptKeys(`a${i}@x.test`, "192.0.2.11"), async () => i)));
    expect(new Set(said)).toEqual(new Set(["right"]));
    expect(loginAttempts.size).toBe(0);
  });

  it("one that fails for another reason neither counts nor blocks the next", async () => {
    const keys = attemptKeys("a@x.test", "192.0.2.12");
    const broken = attempt(keys, async () => {
      throw new Error("the database is away");
    });
    const next = attempt(keys, async () => "in");
    await expect(broken).rejects.toThrow(/away/);
    expect(await next).toBe("in");
    expect(loginAttempts.size).toBe(0);
  });
});

describe("loginAttempts map bound", () => {
  it("stays at or below the cap under a fabricated-identity flood", () => {
    const flood = LOGIN_ATTEMPTS_MAX + 500;
    for (let i = 0; i < flood; i++) {
      fail(`user${i}@spray.test`, `10.${(i >> 8) & 255}.${i & 255}.1`);
    }
    expect(loginAttempts.size).toBeLessThanOrEqual(LOGIN_ATTEMPTS_MAX);
    // Oldest entries were evicted; the most recent ones survive.
    expect(loginAttempts.has("id:user0@spray.test")).toBe(false);
    expect(loginAttempts.has(`id:user${flood - 1}@spray.test`)).toBe(true);
  });
});

describe("known devices", () => {
  const before = process.env.MFA_ENCRYPTION_KEY;
  beforeEach(() => {
    process.env.MFA_ENCRYPTION_KEY = "ab".repeat(32);
  });
  afterAll(() => {
    if (before === undefined) delete process.env.MFA_ENCRYPTION_KEY;
    else process.env.MFA_ENCRYPTION_KEY = before;
  });
  const valueOf = (header: string | null) => decodeURIComponent(/^et_device=([^;]+)/.exec(header ?? "")![1]);

  it("knows the browser for the account that signed in, and for no other", () => {
    const cookie = valueOf(deviceCookieHeader("A@x.test", true));
    expect(cookie).not.toContain("a@x.test");
    expect(isKnownDevice(cookie, "a@x.test")).toBe(true);
    expect(isKnownDevice(cookie, "b@x.test")).toBe(false);
  });

  it("does not take a made-up cookie, or one from another server", () => {
    const cookie = valueOf(deviceCookieHeader("a@x.test", true));
    expect(isKnownDevice("nonsense", "a@x.test")).toBe(false);
    expect(isKnownDevice(null, "a@x.test")).toBe(false);
    process.env.MFA_ENCRYPTION_KEY = "cd".repeat(32);
    expect(isKnownDevice(cookie, "a@x.test")).toBe(false);
  });
});
