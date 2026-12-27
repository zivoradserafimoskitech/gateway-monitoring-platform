// §9.12: the OIDC flow's impure half — discovery, the token exchange and the
// session it ends in. Every decision about whether a token is TRUSTED lives in
// ./oidc.ts and is unit-tested; this file does the network and the database.
import { and, eq, gte, lt } from "drizzle-orm";
import { getDb } from "../queries/connection";
import { oidcLogins, oidcProviders, orgMemberships, users } from "@db/schema";
import type { OidcProvider, User } from "@db/schema";
import type { TrpcContext } from "../context";
import { NO_PASSWORD } from "../lib/auth";
import { decryptSecret } from "../lib/totp";
import { request, type Outgoing } from "../lib/egress";
import {
  buildAuthUrl,
  decideLogin,
  idTokenKid,
  jwksCovers,
  mayLinkAccount,
  OidcError,
  parseDomains,
  pkcePair,
  randomToken,
  verifyIdToken,
  type Jwk,
} from "./oidc";
import { legacyRole, setMembership } from "./accounts";
import { recordSignIn, signIn } from "./sign-in";

const FETCH_TIMEOUT_MS = 8000;
/** How long a started login may take to come back. */
const LOGIN_TTL_MS = 10 * 60_000;

/** JWKS cache. Key rotation at the IdP must be picked up without a restart, so
 *  this is short — and a cache miss costs one request on a path a human is
 *  already waiting on anyway. */
const jwksCache = new Map<string, { at: number; keys: Jwk[] }>();
const JWKS_TTL_MS = 5 * 60_000;
/** A forced refresh still reuses a set this fresh, so a burst of logins
 *  carrying an unknown kid costs one request rather than one each. */
const JWKS_FORCE_MIN_AGE_MS = 30_000;

export function invalidateJwksCache(): void {
  jwksCache.clear();
}

/** Ask the identity provider, under the same guard as every other address that
 *  people enter. */
async function fromProvider<T>(what: string, url: string, asked: Outgoing): Promise<T> {
  const res = await request(url, { timeoutMs: FETCH_TIMEOUT_MS, maxBytes: 256 * 1024, ...asked });
  if (res.status < 200 || res.status >= 300) throw new OidcError(`${what} failed: HTTP ${res.status}`);
  try {
    return JSON.parse(res.body) as T;
  } catch {
    throw new OidcError(`${what} failed: the answer is not JSON`);
  }
}

async function fetchJwks(uri: string, force = false): Promise<Jwk[]> {
  const hit = jwksCache.get(uri);
  if (hit && Date.now() - hit.at < (force ? JWKS_FORCE_MIN_AGE_MS : JWKS_TTL_MS)) return hit.keys;
  const body = await fromProvider<{ keys?: Jwk[] }>("JWKS fetch", uri, { method: "GET" });
  if (!Array.isArray(body.keys) || body.keys.length === 0) throw new OidcError("JWKS contains no keys");
  jwksCache.set(uri, { at: Date.now(), keys: body.keys });
  return body.keys;
}

/**
 * Where the browser may be sent after a successful login.
 *
 * Local paths only. An open redirect on a login callback is how a phishing
 * page borrows somebody else's domain, and "//evil.example" is a protocol
 * relative URL that a naive startsWith("/") test waves through.
 */
export function safeRedirect(raw: string | null | undefined): string {
  if (!raw) return "/";
  if (!raw.startsWith("/") || raw.startsWith("//")) return "/";
  if (raw.includes("\\")) return "/";
  return raw;
}

/** Where to send the browser, and the state it has to bring back. */
export async function startLogin(
  providerId: number,
  redirectUri: string,
  redirectTo: string | null,
): Promise<{ url: string; state: string }> {
  const db = getDb();
  const rows = await db
    .select()
    .from(oidcProviders)
    .where(and(eq(oidcProviders.id, providerId), eq(oidcProviders.enabled, true)))
    .limit(1);
  const provider = rows[0];
  if (!provider) throw new OidcError("no such single sign-on provider");

  const state = randomToken();
  const nonce = randomToken();
  const pkce = pkcePair();
  await db.insert(oidcLogins).values({
    state,
    providerId,
    nonce,
    codeVerifier: pkce.verifier,
    redirectTo: safeRedirect(redirectTo),
    expiresAt: new Date(Date.now() + LOGIN_TTL_MS),
  });
  // Opportunistic cleanup: expired rows are useless and this is the only path
  // that creates them.
  await db.delete(oidcLogins).where(lt(oidcLogins.expiresAt, new Date()));

  const url = buildAuthUrl(
    {
      issuer: provider.issuer,
      clientId: provider.clientId,
      authorizationEndpoint: provider.authorizationEndpoint,
      scopes: provider.scopes,
    },
    redirectUri,
    state,
    nonce,
    pkce,
  );
  return { url, state };
}

type From = Pick<TrpcContext, "req" | "ip">;

export interface CallbackResult {
  /** Set-Cookie headers, in the order they have to be sent. */
  cookies: string[];
  redirectTo: string;
}

export async function completeLogin(
  from: From,
  state: string,
  code: string,
  redirectUri: string,
): Promise<CallbackResult> {
  const db = getDb();
  const [login] = await db
    .select()
    .from(oidcLogins)
    .where(and(eq(oidcLogins.state, state), gte(oidcLogins.expiresAt, new Date())))
    .limit(1);
  if (!login) throw new OidcError("this sign-in attempt has expired or was already used");
  // Single use, deleted before the exchange: a replayed callback must not get
  // a second chance at the same state.
  await db.delete(oidcLogins).where(eq(oidcLogins.state, state));

  const [provider] = await db
    .select()
    .from(oidcProviders)
    .where(and(eq(oidcProviders.id, login.providerId), eq(oidcProviders.enabled, true)))
    .limit(1);
  if (!provider) throw new OidcError("this provider is no longer enabled");

  const seen = { email: "" };
  try {
    const user = await personVouchedFor(provider, login, code, redirectUri, seen);
    const { cookies } = await signIn(from, user, {
      procedure: "auth.sso",
      note: provider.name,
      viaSso: true,
      // An organisation's provider says whatever its administrator makes it
      // say. Inside that organisation they decide who is who anyway; anywhere
      // else the person belongs to, its word opens nothing.
      limitedToOrgId: provider.orgId,
    });
    return { cookies, redirectTo: safeRedirect(login.redirectTo) };
  } catch (e) {
    await recordSignIn(
      from,
      { email: seen.email || "—", orgId: provider.orgId },
      "auth.sso",
      `FAILED: ${provider.name}: ${e instanceof Error ? e.message : String(e)}`,
    );
    throw e;
  }
}

/** The account the provider's answer is about; a new one where the provider
 *  may make them. */
async function personVouchedFor(
  provider: OidcProvider,
  login: typeof oidcLogins.$inferSelect,
  code: string,
  redirectUri: string,
  seen: { email: string },
): Promise<User> {
  const db = getDb();
  const body = new URLSearchParams({
    grant_type: "authorization_code",
    code,
    redirect_uri: redirectUri,
    client_id: provider.clientId,
    code_verifier: login.codeVerifier,
  });
  const headers: Record<string, string> = { "content-type": "application/x-www-form-urlencoded" };
  if (provider.clientSecretEnc) {
    // Basic auth rather than a body parameter: client_secret_basic is what
    // most IdPs expect, and it keeps the secret out of anything that logs
    // request bodies.
    const secret = decryptSecret(provider.clientSecretEnc);
    headers.authorization = `Basic ${Buffer.from(`${provider.clientId}:${secret}`).toString("base64")}`;
  }
  const tokens = await fromProvider<{ id_token?: string }>("token exchange", provider.tokenEndpoint, { headers, body: body.toString() });
  if (!tokens.id_token) throw new OidcError("the identity provider returned no id_token");

  let jwks = await fetchJwks(provider.jwksUri);
  // Key rotation: an IdP publishes its new key and starts signing with it,
  // and a set cached a minute earlier does not have it yet. Without this one
  // refresh, every login failed with "no key matches" until the cache expired.
  if (!jwksCovers(jwks, idTokenKid(tokens.id_token))) jwks = await fetchJwks(provider.jwksUri, true);
  const claims = verifyIdToken(tokens.id_token, {
    issuer: provider.issuer,
    clientId: provider.clientId,
    nonce: login.nonce,
    jwks,
  });

  // One row, looked up by email the way password login does it (stored and
  // compared lower-case) — not a scan of every user in the installation.
  const email = typeof claims.email === "string" ? claims.email.trim().toLowerCase() : "";
  seen.email = email;
  const [existing] = email ? await db.select().from(users).where(eq(users.email, email)).limit(1) : [];

  const decision = decideLogin(
    claims,
    {
      allowedDomains: parseDomains(provider.allowedDomains),
      autoProvision: provider.autoProvision,
      defaultRole: provider.defaultRole,
      providerOrgId: provider.orgId,
    },
    new Set(existing ? [existing.email.toLowerCase()] : []),
  );
  if (decision.kind === "reject") throw new OidcError(decision.reason);

  if (decision.kind === "link") {
    if (!existing) throw new OidcError("account disappeared mid-login");
    // The tenant boundary: mayLinkAccount.
    const memberships = await db
      .select({ orgId: orgMemberships.orgId })
      .from(orgMemberships)
      .where(eq(orgMemberships.userId, existing.id));
    const gate = mayLinkAccount(provider.orgId, {
      // Truthy, not === true: the same rule as isSuper, since a raw driver
      // hands a MySQL boolean back as 1. Erring here would let an org's IdP in.
      isSuperadmin: Boolean(existing.isSuperadmin),
      disabled: existing.disabled !== 0,
      orgIds: memberships.map((m) => m.orgId),
    });
    if (!gate.ok) throw new OidcError(gate.reason);
    return existing;
  }
  // decideLogin refuses provisioning through a global provider, so the org
  // is known here; the check is what lets the type say so.
  if (provider.orgId === null) throw new OidcError("a global provider cannot create accounts");
  const [{ id }] = await db
    .insert(users)
    .values({
      email: decision.email,
      name: decision.name ?? decision.email,
      passwordHash: NO_PASSWORD,
      role: legacyRole(decision.role),
      orgId: provider.orgId,
    })
    .$returningId();
  await setMembership(id, provider.orgId, decision.role);
  const [created] = await db.select().from(users).where(eq(users.id, id)).limit(1);
  return created;
}
