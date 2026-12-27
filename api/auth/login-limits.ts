// Audit P1-4: how often somebody may try to sign in.
//
// Two counters per attempt: one for the account, one for the address it comes
// from. A single one for the pair let both credential spraying (one host, many
// accounts) and distributed guessing (one account, many hosts) through, because
// every pair was new. An attempt is refused when EITHER counter is locked.
//
// Counting has a price: anybody who knows an operator's e-mail can keep them
// locked out, and so can colleagues who mistype, as a control room shares one
// address. So a browser that has signed in to the account before has a counter
// of its own, which neither can reach ("known device").
import { eq, inArray, lt } from "drizzle-orm";
import { TRPCError } from "@trpc/server";
import { getDb } from "../queries/connection";
import { loginAttempts as loginAttemptsTable } from "@db/schema";
import { decryptSecret, encryptSecret, mfaConfigured } from "../lib/totp";

const LOGIN_WINDOW_MS = 5 * 60_000; // failures are counted over 5 minutes
const LOGIN_LOCKOUT_MS = 15 * 60_000; // lockout duration
/** More wrong answers than this within the window lock the account, or the
 *  address. A whole office can share an address, and mistype on a Monday. */
const ACCOUNT_MAX_FAILURES = 5;
export const ADDRESS_MAX_FAILURES = 30;
const isAddress = (key: string) => key.startsWith("ip:");
const maxFailures = (key: string) => (isAddress(key) ? ADDRESS_MAX_FAILURES : ACCOUNT_MAX_FAILURES);
/** Progressive delay: this long × failures so far. (An object, for the tests.) */
export const pace = { delayStepMs: 500 };
// Bound the map so a spray across fabricated identities cannot grow it
// without limit: past the cap, sweep expired entries, then evict oldest.
export const LOGIN_ATTEMPTS_MAX = 20_000;

type LoginAttempts = { failures: number[]; lockedUntil: number };
/** This replica's own count: the fast path, and what is left when the
 *  database cannot be reached. The table is what makes the budget global. */
export const loginAttempts = new Map<string, LoginAttempts>();

/** The counters an attempt is held against, the one of the account first. */
export function attemptKeys(email: string, ip: string | null, knownDevice = false): string[] {
  if (knownDevice) return [`known:${email.toLowerCase()}`];
  return [`id:${email.toLowerCase()}`, ...(ip ? [`ip:${ip}`] : [])];
}

function recentFailures(rec: LoginAttempts | undefined, now: number): number {
  if (!rec) return 0;
  rec.failures = rec.failures.filter((t) => now - t < LOGIN_WINDOW_MS);
  return rec.failures.length;
}

/** Worst lockout of these keys, and failures of the account, recorded by ANY replica. */
async function dbLoginState(keys: string[], now: number): Promise<{ lockedUntil: number; failures: number }> {
  try {
    const rows = await getDb()
      .select()
      .from(loginAttemptsTable)
      .where(inArray(loginAttemptsTable.attemptKey, keys));
    let lockedUntil = 0;
    let failures = 0;
    for (const row of rows) {
      if (row.lockedUntil) lockedUntil = Math.max(lockedUntil, row.lockedUntil.getTime());
      if (isAddress(row.attemptKey)) continue;
      const times = Array.isArray(row.failures) ? (row.failures as number[]) : [];
      failures = Math.max(failures, times.filter((t) => now - t < LOGIN_WINDOW_MS).length);
    }
    return { lockedUntil, failures };
  } catch {
    return { lockedUntil: 0, failures: 0 };
  }
}

async function dbRecordFailure(keys: string[], now: number): Promise<void> {
  try {
    const db = getDb();
    for (const key of keys) {
      const rows = await db
        .select()
        .from(loginAttemptsTable)
        .where(eq(loginAttemptsTable.attemptKey, key))
        .limit(1);
      const prior = rows[0];
      const times = (Array.isArray(prior?.failures) ? (prior!.failures as number[]) : []).filter(
        (t) => now - t < LOGIN_WINDOW_MS,
      );
      times.push(now);
      const stillLocked = prior?.lockedUntil && prior.lockedUntil.getTime() > now;
      const lockedUntil =
        times.length > maxFailures(key) && !stillLocked
          ? new Date(now + LOGIN_LOCKOUT_MS)
          : (prior?.lockedUntil ?? null);
      if (prior) {
        await db
          .update(loginAttemptsTable)
          .set({ failures: times, lockedUntil })
          .where(eq(loginAttemptsTable.attemptKey, key));
      } else {
        await db.insert(loginAttemptsTable).values({ attemptKey: key, failures: times, lockedUntil });
      }
    }
    // Rows whose window has long passed are dead weight; drop them cheaply.
    await db
      .delete(loginAttemptsTable)
      .where(lt(loginAttemptsTable.updatedAt, new Date(now - LOGIN_WINDOW_MS - LOGIN_LOCKOUT_MS)));
  } catch {
    // Best effort: the in-memory counter still applies on this replica.
  }
}

const tooMany = () =>
  // The same for every address: it must not tell which ones have an account.
  new TRPCError({ code: "TOO_MANY_REQUESTS", message: "Too many attempts. Try again in 15 minutes." });

/** Throws 429 when any of the keys is locked out here. */
function refuseLocked(keys: string[], now = Date.now()): void {
  if (keys.some((key) => (loginAttempts.get(key)?.lockedUntil ?? 0) > now)) throw tooMany();
}

/** Throws 429 when any of the keys is locked out; otherwise waits a little
 *  longer for every recent failure of the account. */
export async function loginThrottle(keys: string[]): Promise<void> {
  const now = Date.now();
  refuseLocked(keys, now);
  // A lockout earned against another replica counts here too.
  const shared = await dbLoginState(keys, now);
  if (shared.lockedUntil > now) throw tooMany();
  const failures = Math.max(shared.failures, recentFailures(loginAttempts.get(keys[0]), now));
  if (failures > 0) await new Promise((resolve) => setTimeout(resolve, pace.delayStepMs * failures));
}

/** The last one waiting for each key. */
const turns = new Map<string, Promise<unknown>>();

/** Runs what is asked for under one key one after the other, on this replica. */
export async function inTurn<T>(key: string, run: () => Promise<T>): Promise<T> {
  const before = turns.get(key);
  const mine = (async () => {
    await before?.catch(() => {});
    return run();
  })();
  turns.set(key, mine);
  try {
    return await mine;
  } finally {
    if (turns.get(key) === mine) turns.delete(key);
  }
}

/**
 * One try at a password or a code: refused while the account or the address is
 * locked, and counted when `check` finds it wrong (null).
 *
 * One at a time for an account, and for an address: tries made together would
 * all be let through by a count that none of them has reached yet, and a single
 * request can carry hundreds of them.
 */
export function attempt<T>(keys: string[], check: () => Promise<T | null>): Promise<T | null> {
  const [account, address] = keys;
  const once = async () => {
    refuseLocked(keys); // who was before us in the queue may have used up the last one
    const result = await check();
    if (result === null) recordLoginFailure(keys);
    return result;
  };
  return inTurn(account, async () => {
    await loginThrottle(keys);
    return address === undefined ? once() : inTurn(address, once);
  });
}

export function recordLoginFailure(keys: string[]): void {
  const now = Date.now();
  // Share the failure with the other replicas. Fire-and-forget: the caller is
  // an authentication path and must not wait on a write, and the map below
  // already covers a repeat attempt against THIS replica within the window.
  void dbRecordFailure(keys, now);
  for (const key of keys) {
    const rec = loginAttempts.get(key) ?? { failures: [], lockedUntil: 0 };
    recentFailures(rec, now);
    rec.failures.push(now);
    if (rec.failures.length > maxFailures(key) && rec.lockedUntil <= now) {
      rec.lockedUntil = now + LOGIN_LOCKOUT_MS;
      // Audit trail: a lockout is security-relevant — keep it in the server log
      // (key carries email or IP but no password material).
      console.warn(`[auth] login lockout 15min for ${key} after ${rec.failures.length} failed attempts`);
    }
    loginAttempts.set(key, rec);
  }
  // Bound memory: past the cap, evict oldest-first (Map iteration order is
  // insertion order). Unlocked entries go first — an ACTIVE lock is only
  // evicted when every entry is locked, so a flood of fabricated identities
  // cannot wash out a real lockout while alternatives exist. (Failures older
  // than LOGIN_WINDOW_MS are dead weight; oldest-first eviction removes them
  // naturally, and recentFailures() also prunes on access.)
  if (loginAttempts.size > LOGIN_ATTEMPTS_MAX) {
    let overflow = loginAttempts.size - LOGIN_ATTEMPTS_MAX;
    for (const [k, v] of loginAttempts) {
      if (overflow <= 0) break;
      if (v.lockedUntil <= now) {
        loginAttempts.delete(k);
        overflow--;
      }
    }
    for (const k of loginAttempts.keys()) {
      if (overflow <= 0) break;
      loginAttempts.delete(k);
      overflow--;
    }
  }
}

/** After a sign-in. The address keeps its count: whoever has one account here
 *  could otherwise start afresh after every five guesses at the others. */
export async function clearLoginFailures(keys: string[]): Promise<void> {
  const ofAccount = keys.filter((k) => !isAddress(k));
  for (const key of ofAccount) loginAttempts.delete(key);
  try {
    await getDb().delete(loginAttemptsTable).where(inArray(loginAttemptsTable.attemptKey, ofAccount));
  } catch {
    // Best effort: the rows age out.
  }
}

// ─── Known devices ───────────────────────────────────────────────────────────
// The cookie holds the address, sealed with the server's key: it opens nothing
// by itself, it only says that this browser has signed in to it before.
export const DEVICE_COOKIE = "et_device";
const DEVICE_COOKIE_DAYS = 180;

export function deviceCookieHeader(email: string, secure: boolean): string | null {
  if (!mfaConfigured()) return null;
  const sealed = encodeURIComponent(encryptSecret(`device:${email.toLowerCase()}`));
  return `${DEVICE_COOKIE}=${sealed}; Path=/api/trpc; HttpOnly; SameSite=Lax; Max-Age=${DEVICE_COOKIE_DAYS * 86_400}${secure ? "; Secure" : ""}`;
}

export function isKnownDevice(cookie: string | null, email: string): boolean {
  if (!cookie || !mfaConfigured()) return false;
  try {
    return decryptSecret(cookie) === `device:${email.toLowerCase()}`;
  } catch {
    return false; // not ours, or sealed with a key that has been replaced
  }
}
