// v7/C1: password hashing (scrypt, no deps) + session tokens.
import crypto from "node:crypto";
import { promisify } from "node:util";
import { and, eq, lt, ne } from "drizzle-orm";
import { getDb } from "../queries/connection";
import { orgMemberships, orgs, sessions, users } from "@db/schema";
import { actingAs, type SessionUser } from "../auth/acting";
import { mfaConfigured } from "./totp";

const SCRYPT_N = 16384;
export const SESSION_TTL_MS = 7 * 24 * 3600 * 1000; // 7 days
export const SESSION_COOKIE = "et_session";

// ─── Request scheme and session cookie ───────────────────────────────────────
// Shared by the tRPC login procedures and the OIDC callback, which used to
// carry separate copies of the same security-relevant cookie string.

/**
 * Was this request made over HTTPS by the BROWSER?
 *
 * Behind the TLS-terminating proxy (deploy/nginx.conf) the app itself is
 * spoken to over plain HTTP, so `req.url` says http:// for every request;
 * X-Forwarded-Proto is what the proxy says the browser actually used.
 */
export function isSecureReq(req: Request): boolean {
  return req.headers.get("x-forwarded-proto") === "https" || req.url.startsWith("https:");
}

/**
 * The origin the browser sees, for building absolute URLs that leave this
 * server — chiefly the OIDC redirect_uri, which an identity provider compares
 * EXACTLY against the one registered with it.
 *
 * PUBLIC_URL wins when set, because it is the only answer that cannot be
 * wrong about a proxy chain. Otherwise it is derived the way nginx describes
 * the request: X-Forwarded-Proto for the scheme, Host for the authority.
 * Building it from `req.url` alone gives http:// behind the proxy, which no
 * provider will accept against a registered https:// URI.
 */
export function publicOrigin(req: Request): string {
  const configured = process.env.PUBLIC_URL?.trim();
  if (configured) return new URL(configured).origin;
  const url = new URL(req.url);
  const scheme = isSecureReq(req) ? "https" : url.protocol.replace(/:$/, "");
  const host = req.headers.get("host") ?? url.host;
  return `${scheme}://${host}`;
}

// Lax: sent with links that lead here, never with what another site's page asks
// for. It used to be SameSite=None, for the app shown inside somebody else's
// page; there the token goes in a header instead (auth.login, `embedded`).
export function cookieHeader(token: string, expiresAt: Date, secure: boolean): string {
  return `${SESSION_COOKIE}=${encodeURIComponent(token)}; Path=/; HttpOnly; SameSite=Lax; Expires=${expiresAt.toUTCString()}${secure ? "; Secure" : ""}`;
}

export function clearCookieHeader(secure: boolean): string {
  return `${SESSION_COOKIE}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0${secure ? "; Secure" : ""}`;
}

/** Before 0046 the cookie was partitioned, which makes it a different cookie of
 *  the same name: it would go on being sent, first, next to the new one. */
export function clearLegacyCookieHeader(): string {
  return `${SESSION_COOKIE}=; Path=/; HttpOnly; SameSite=None; Secure; Partitioned; Max-Age=0`;
}

// Off the event loop: at this cost scryptSync stopped the whole process, the
// telemetry of every gateway included, for a twentieth of a second per sign-in.
const scrypt = promisify<string, Buffer, number, crypto.ScryptOptions, Buffer>(crypto.scrypt);

export async function hashPassword(password: string): Promise<string> {
  const salt = crypto.randomBytes(16);
  const hash = await scrypt(password, salt, 64, { N: SCRYPT_N });
  return `scrypt:${salt.toString("hex")}:${hash.toString("hex")}`;
}

/** Stored for an account that signs in through its organisation: no password
 *  matches it. */
export const NO_PASSWORD = "none";

/** With `stored` undefined (no such account) it takes as long as with one, so
 *  that the time of the answer does not tell which addresses have an account. */
export async function verifyPassword(password: string, stored: string | undefined): Promise<boolean> {
  const [scheme, saltHex, hashHex] = (stored ?? "").split(":");
  const usable = scheme === "scrypt" && Boolean(saltHex) && Boolean(hashHex);
  const salt = usable ? Buffer.from(saltHex, "hex") : Buffer.alloc(16);
  const hash = await scrypt(password, salt, 64, { N: SCRYPT_N });
  const expected = usable ? Buffer.from(hashHex, "hex") : Buffer.alloc(64);
  return hash.length === expected.length && crypto.timingSafeEqual(hash, expected) && usable;
}

export function tokenHash(token: string): string {
  return crypto.createHash("sha256").update(token).digest("hex");
}

export async function createSession(
  userId: number,
  opts: { viaSso?: boolean; limitedToOrgId?: number | null } = {},
): Promise<{ token: string; expiresAt: Date }> {
  const token = crypto.randomBytes(32).toString("hex");
  const expiresAt = new Date(Date.now() + SESSION_TTL_MS);
  const db = getDb();
  await db.insert(sessions).values({
    tokenHash: tokenHash(token),
    userId,
    viaSso: opts.viaSso ?? false,
    limitedToOrgId: opts.limitedToOrgId ?? null,
    expiresAt,
  });
  await db.update(users).set({ lastSignInAt: new Date() }).where(eq(users.id, userId));
  return { token, expiresAt };
}

export async function revokeSession(token: string): Promise<void> {
  await getDb().delete(sessions).where(eq(sessions.tokenHash, tokenHash(token)));
  userCache.delete(tokenHash(token));
}

/** Sign an account out everywhere, or everywhere but here. */
export async function revokeSessionsOf(userId: number, exceptToken?: string | null): Promise<void> {
  await getDb()
    .delete(sessions)
    .where(and(eq(sessions.userId, userId), exceptToken ? ne(sessions.tokenHash, tokenHash(exceptToken)) : undefined));
  evictUserCacheForUser(userId);
}

export async function actInOrg(token: string, orgId: number | null): Promise<void> {
  await getDb().update(sessions).set({ actingOrgId: orgId }).where(eq(sessions.tokenHash, tokenHash(token)));
  userCache.delete(tokenHash(token));
}

// Short-lived in-process cache — the DB lookup would otherwise run per tRPC
// call. Another replica notices a change of role up to this much later; a
// deleted session too.
const userCache = new Map<string, { at: number; user: SessionUser | null }>();
const USER_CACHE_TTL_MS = 30_000;
/** Tokens that belong to nobody are remembered too, and anybody can make them up. */
const USER_CACHE_MAX = 10_000;

export async function userForToken(token: string | undefined | null): Promise<SessionUser | null> {
  if (!token) return null;
  const th = tokenHash(token);
  const cached = userCache.get(th);
  if (cached && Date.now() - cached.at < USER_CACHE_TTL_MS) return cached.user;
  const user = await loadSessionUser(th);
  if (userCache.size >= USER_CACHE_MAX) userCache.clear();
  userCache.set(th, { at: Date.now(), user });
  return user;
}

async function loadSessionUser(th: string): Promise<SessionUser | null> {
  const db = getDb();
  const [row] = await db
    .select({ user: users, session: sessions })
    .from(sessions)
    .innerJoin(users, eq(sessions.userId, users.id))
    .where(eq(sessions.tokenHash, th))
    .limit(1);
  if (!row || row.session.expiresAt <= new Date() || row.user.disabled !== 0) return null;
  const memberships = await db
    .select({ orgId: orgMemberships.orgId, role: orgMemberships.role, requireMfa: orgs.requireMfa })
    .from(orgMemberships)
    .innerJoin(orgs, eq(orgMemberships.orgId, orgs.id))
    .where(eq(orgMemberships.userId, row.user.id))
    .orderBy(orgMemberships.orgId);
  return actingAs(row.user, row.session, memberships, {
    mfaForAll: process.env.MFA_REQUIRED === "true",
    mfaAvailable: mfaConfigured(),
  });
}

/** Everybody: after a change that concerns more than one account. */
export function evictUserCache(): void {
  userCache.clear();
}

export function evictUserCacheForUser(userId: number): void {
  for (const [th, entry] of userCache) {
    if (entry.user?.id === userId) userCache.delete(th);
  }
}

// Opportunistic sweep of expired sessions (called on login — cheap, rare enough).
export async function pruneExpiredSessions(): Promise<void> {
  await getDb().delete(sessions).where(lt(sessions.expiresAt, new Date()));
}
