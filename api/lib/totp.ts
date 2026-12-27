// audit #23: TOTP MFA (RFC 6238) via otplib v13.
//  - Secrets are AES-256-GCM encrypted at rest (key from MFA_ENCRYPTION_KEY,
//    derived from SESSION_SECRET as fallback).
//  - 8 single-use backup codes per user, sha256-hashed (same discipline as
//    API keys: raw codes are shown exactly once).
//  - In-memory pending-login store for the 2-step login challenge (5 min TTL,
//    single-use, max 5 attempts) — same process-local pattern as the login
//    limiter in api/routers/auth.ts.
import crypto from "node:crypto";
import { generate, verify, generateSecret, generateURI } from "otplib";

export const MFA_ISSUER = "VoltTrade Cloud";
export const TOTP_PERIOD_S = 30;
export const BACKUP_CODE_COUNT = 8;
export const MFA_PENDING_TTL_MS = 5 * 60_000;
export const MFA_PENDING_MAX_ATTEMPTS = 5;

// ─── TOTP secrets ────────────────────────────────────────────────────────────

/** New random base32 secret (20 bytes / 160 bits) for authenticator apps. */
export function generateTotpSecret(): string {
  return generateSecret();
}

/** otpauth:// URI for QR provisioning (scan with any RFC 6238 app). */
export function totpKeyUri(email: string, secret: string): string {
  return generateURI({ issuer: MFA_ISSUER, label: email, secret });
}

/** Verify a TOTP code against a raw base32 secret. epoch/window/digits injectable for tests. */
export async function verifyTotpCode(
  secret: string,
  code: string,
  opts: { window?: number; epoch?: number; digits?: 6 | 7 | 8 } = {},
): Promise<boolean> {
  const window = opts.window ?? 1;
  try {
    const result = await verify({
      secret,
      token: code.trim(),
      digits: opts.digits ?? 6,
      epoch: opts.epoch,
      epochTolerance: window * TOTP_PERIOD_S,
    });
    return result.valid;
  } catch (e) {
    // otplib throws on malformed tokens (e.g. a 9-char backup code like
    // "xxxx-xxxx") instead of returning {valid:false}. A malformed TOTP is
    // simply an invalid TOTP — return false so callers can fall through to
    // backup-code verification. Anything else (unexpected) still propagates.
    if (e instanceof Error && /token|digit|invalid/i.test(e.message)) return false;
    throw e;
  }
}

/** Generate the current TOTP code (test helper / symmetry with verifyTotpCode). */
export async function generateTotpCode(
  secret: string,
  opts: { digits?: 6 | 7 | 8; epoch?: number } = {},
): Promise<string> {
  return generate({ secret, digits: opts.digits ?? 6, epoch: opts.epoch });
}

// ─── At-rest encryption (AES-256-GCM) ────────────────────────────────────────

export class MfaNotConfiguredError extends Error {
  constructor() {
    super("This server is not set up for two-factor sign-in (MFA_ENCRYPTION_KEY is missing)");
    this.name = "MfaNotConfiguredError";
  }
}

function mfaKey(): Buffer | null {
  const hex = process.env.MFA_ENCRYPTION_KEY;
  if (hex) {
    if (!/^[0-9a-fA-F]{64}$/.test(hex)) {
      throw new Error("MFA_ENCRYPTION_KEY must be 64 hex chars (32 bytes)");
    }
    return Buffer.from(hex, "hex");
  }
  const sessionSecret = process.env.SESSION_SECRET;
  if (sessionSecret) {
    // Derive a stable 32-byte key — domain-separated so the session secret
    // itself is never used directly as an encryption key.
    return crypto.createHash("sha256").update(`volttrade-mfa:${sessionSecret}`).digest();
  }
  return null;
}

/** True when an encryption key source is available (MFA usable on this server). */
export function mfaConfigured(): boolean {
  return mfaKey() !== null;
}

/** Encrypt a base32 TOTP secret for storage: "v1:<ivHex>:<tagHex>:<cipherHex>". */
export function encryptSecret(secret: string): string {
  const key = mfaKey();
  if (!key) throw new MfaNotConfiguredError();
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv("aes-256-gcm", key, iv);
  const data = Buffer.concat([cipher.update(secret, "utf8"), cipher.final()]);
  return `v1:${iv.toString("hex")}:${cipher.getAuthTag().toString("hex")}:${data.toString("hex")}`;
}

/** Reverse of encryptSecret; throws on tampered/malformed ciphertext (GCM auth tag). */
export function decryptSecret(secretEnc: string): string {
  const key = mfaKey();
  if (!key) throw new MfaNotConfiguredError();
  const [v, ivHex, tagHex, dataHex] = secretEnc.split(":");
  if (v !== "v1" || !ivHex || !tagHex || !dataHex) {
    throw new Error("Malformed encrypted TOTP secret");
  }
  const decipher = crypto.createDecipheriv("aes-256-gcm", key, Buffer.from(ivHex, "hex"));
  decipher.setAuthTag(Buffer.from(tagHex, "hex"));
  return Buffer.concat([decipher.update(Buffer.from(dataHex, "hex")), decipher.final()]).toString("utf8");
}

/**
 * Verify a code against the ENCRYPTED secret stored in users.totp_secret_enc.
 *
 * Returns the accepted time-step number, or null when the code is invalid.
 * Replay protection (audit wave4): a step `<= lastUsedStep` is never accepted,
 * so a code captured by a phishing proxy / shoulder-surf / screen share cannot
 * be replayed inside the ±window period (up to 90s otherwise). Callers MUST
 * persist the returned step to users.totp_last_step before treating the
 * operation as successful.
 *
 * otplib's `verify` does not report WHICH step matched, so each candidate
 * step is probed individually (most likely first: current, −1, +1, …) with
 * `epochTolerance: 0`, and the first valid step `> lastUsedStep` wins.
 * (otplib epoch is in SECONDS — verified against 13.4.1.)
 */
export async function verifyTotp(
  secretEnc: string,
  code: string,
  lastUsedStep: number | null,
  window = 1,
): Promise<number | null> {
  const secret = decryptSecret(secretEnc);
  const currentStep = Math.floor(Date.now() / 1000 / TOTP_PERIOD_S);
  const candidates: number[] = [currentStep];
  for (let i = 1; i <= window; i++) candidates.push(currentStep - i, currentStep + i);
  for (const step of candidates) {
    if (step < 0) continue;
    if (lastUsedStep !== null && step <= lastUsedStep) continue; // already used → replay
    try {
      const result = await verify({
        secret,
        token: code.trim(),
        digits: 6,
        epoch: step * TOTP_PERIOD_S,
        epochTolerance: 0,
      });
      if (result.valid) return step;
    } catch (e) {
      // Same contract as verifyTotpCode (197cd74): a malformed token (e.g. a
      // 9-char backup code like "xxxx-xxxx") is an invalid TOTP, not an
      // exception — return null so callers fall through to backup codes.
      if (e instanceof Error && /token|digit|invalid/i.test(e.message)) return null;
      throw e;
    }
  }
  return null;
}

// ─── Backup codes ────────────────────────────────────────────────────────────

/** Normalize user input: lowercase, keep the dash (format xxxx-xxxx). */
export function normalizeBackupCode(code: string): string {
  return code.trim().toLowerCase();
}

export function hashBackupCode(code: string): string {
  return crypto.createHash("sha256").update(normalizeBackupCode(code)).digest("hex");
}

/** 8 fresh codes in xxxx-xxxx form; store ONLY the hashes, show raw once. */
export function generateBackupCodes(): { raw: string[]; hashes: string[] } {
  const raw = Array.from({ length: BACKUP_CODE_COUNT }, () => {
    const h = crypto.randomBytes(4).toString("hex");
    return `${h.slice(0, 4)}-${h.slice(4)}`;
  });
  return { raw, hashes: raw.map(hashBackupCode) };
}

/** A 6-digit TOTP code or a backup code? TOTP first; fallback to backup. */
export function looksLikeBackupCode(code: string): boolean {
  return /^[0-9a-f]{4}-[0-9a-f]{4}$/i.test(code.trim());
}

// ─── Pending-login store (2-step login challenge) ────────────────────────────

export type MfaPendingEntry = { userId: number; createdAt: number; attempts: number };

// Every method is async because the production store lives in the database:
// a challenge issued by one replica must be answerable on another. The
// in-memory implementation below stays for unit tests and satisfies the same
// contract.
export type MfaPendingStore = {
  /** Start a challenge after the password step succeeds. */
  create: (userId: number) => Promise<string>;
  /** Valid (unexpired) entry or null; expired entries are swept. */
  peek: (token: string) => Promise<MfaPendingEntry | null>;
  /** Record a failed code attempt; destroys the challenge at maxAttempts. */
  fail: (token: string) => Promise<{ attempts: number; destroyed: boolean }>;
  /** Single-use success path: returns and removes the entry. */
  consume: (token: string) => Promise<MfaPendingEntry | null>;
  size: () => Promise<number>;
};

/**
 * Process-local pending store. Used by unit tests, and as the fallback when no
 * database is reachable. `now` is injectable so TTL and attempt logic can be
 * driven deterministically.
 */
export function createMfaPendingStore(
  opts: { ttlMs?: number; maxAttempts?: number; now?: () => number } = {},
): MfaPendingStore {
  const ttlMs = opts.ttlMs ?? MFA_PENDING_TTL_MS;
  const maxAttempts = opts.maxAttempts ?? MFA_PENDING_MAX_ATTEMPTS;
  const now = opts.now ?? (() => Date.now());
  const map = new Map<string, MfaPendingEntry>();

  function valid(token: string): MfaPendingEntry | null {
    const entry = map.get(token);
    if (!entry) return null;
    if (now() - entry.createdAt > ttlMs) {
      map.delete(token);
      return null;
    }
    return entry;
  }

  return {
    async create(userId) {
      // Bound memory: sweep expired entries when the map grows large.
      if (map.size > 10_000) {
        for (const [k, v] of map) if (now() - v.createdAt > ttlMs) map.delete(k);
      }
      const token = crypto.randomBytes(32).toString("hex");
      map.set(token, { userId, createdAt: now(), attempts: 0 });
      return token;
    },
    async peek(token) {
      return valid(token);
    },
    async fail(token) {
      const entry = valid(token);
      if (!entry) return { attempts: 0, destroyed: false };
      entry.attempts += 1;
      if (entry.attempts >= maxAttempts) {
        map.delete(token); // challenge destroyed — user must log in again
        return { attempts: entry.attempts, destroyed: true };
      }
      return { attempts: entry.attempts, destroyed: false };
    },
    async consume(token) {
      const entry = valid(token);
      if (!entry) return null;
      map.delete(token);
      return entry;
    },
    size: async () => map.size,
  };
}

/**
 * Database-backed pending store.
 *
 * Falls back to a process-local map when the database is unreachable, so a
 * database blip degrades multi-factor to the previous single-replica behaviour
 * rather than locking everyone out of the platform.
 */
export function createDbMfaPendingStore(
  opts: { ttlMs?: number; maxAttempts?: number } = {},
): MfaPendingStore {
  const ttlMs = opts.ttlMs ?? MFA_PENDING_TTL_MS;
  const maxAttempts = opts.maxAttempts ?? MFA_PENDING_MAX_ATTEMPTS;
  const fallback = createMfaPendingStore(opts);

  const expired = (createdAt: Date) => Date.now() - createdAt.getTime() > ttlMs;

  return {
    async create(userId) {
      const token = crypto.randomBytes(32).toString("hex");
      try {
        const { getDb } = await import("../queries/connection");
        const { mfaPendingChallenges } = await import("@db/schema");
        const { lt } = await import("drizzle-orm");
        const db = getDb();
        // Opportunistic sweep: expired challenges are dead weight.
        await db
          .delete(mfaPendingChallenges)
          .where(lt(mfaPendingChallenges.createdAt, new Date(Date.now() - ttlMs)));
        await db.insert(mfaPendingChallenges).values({ token, userId, attempts: 0 });
        return token;
      } catch (err) {
        console.warn(
          "[mfa] pending store unavailable, using process-local fallback:",
          err instanceof Error ? err.message : err,
        );
        return fallback.create(userId);
      }
    },

    async peek(token) {
      try {
        const { getDb } = await import("../queries/connection");
        const { mfaPendingChallenges } = await import("@db/schema");
        const { eq } = await import("drizzle-orm");
        const rows = await getDb()
          .select()
          .from(mfaPendingChallenges)
          .where(eq(mfaPendingChallenges.token, token))
          .limit(1);
        const row = rows[0];
        if (!row) return fallback.peek(token);
        if (expired(row.createdAt)) {
          await getDb().delete(mfaPendingChallenges).where(eq(mfaPendingChallenges.token, token));
          return null;
        }
        return { userId: row.userId, createdAt: row.createdAt.getTime(), attempts: row.attempts };
      } catch {
        return fallback.peek(token);
      }
    },

    async fail(token) {
      try {
        const { getDb } = await import("../queries/connection");
        const { mfaPendingChallenges } = await import("@db/schema");
        const { eq, sql } = await import("drizzle-orm");
        const db = getDb();
        const current = await this.peek(token);
        if (!current) return { attempts: 0, destroyed: false };
        const attempts = current.attempts + 1;
        if (attempts >= maxAttempts) {
          // Challenge destroyed — the user must start again from the password.
          await db.delete(mfaPendingChallenges).where(eq(mfaPendingChallenges.token, token));
          return { attempts, destroyed: true };
        }
        await db
          .update(mfaPendingChallenges)
          .set({ attempts: sql`${mfaPendingChallenges.attempts} + 1` })
          .where(eq(mfaPendingChallenges.token, token));
        return { attempts, destroyed: false };
      } catch {
        return fallback.fail(token);
      }
    },

    async consume(token) {
      try {
        const entry = await this.peek(token);
        if (!entry) return null;
        const { getDb } = await import("../queries/connection");
        const { mfaPendingChallenges } = await import("@db/schema");
        const { eq } = await import("drizzle-orm");
        // Single use: the DELETE must be what authorises the login, so a
        // replayed token cannot pass twice.
        const res = await getDb()
          .delete(mfaPendingChallenges)
          .where(eq(mfaPendingChallenges.token, token));
        const head = Array.isArray(res) ? res[0] : res;
        const removed = Number((head as { affectedRows?: number } | undefined)?.affectedRows ?? 0);
        if (removed !== 1) return fallback.consume(token);
        return entry;
      } catch {
        return fallback.consume(token);
      }
    },

    async size() {
      try {
        const { getDb } = await import("../queries/connection");
        const { mfaPendingChallenges } = await import("@db/schema");
        const rows = await getDb().select({ token: mfaPendingChallenges.token }).from(mfaPendingChallenges);
        return rows.length;
      } catch {
        return fallback.size();
      }
    },
  };
}

/**
 * Store used by the auth router. Database-backed, so a challenge issued by one
 * replica can be answered on another — the per-process map rejected a correct
 * second factor whenever the load balancer moved the request.
 */
export const mfaPending: MfaPendingStore = createDbMfaPendingStore();
