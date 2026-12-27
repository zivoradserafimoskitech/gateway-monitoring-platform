// Signing in, and one's own account. Other people's accounts: ./people.
import { z } from "zod";
import crypto from "node:crypto";
import { and, eq, gt, isNull, lt, or } from "drizzle-orm";
import { TRPCError } from "@trpc/server";
import QRCode from "qrcode";
import { account, createRouter, publicQuery } from "../middleware";
import { getDb } from "../queries/connection";
import { mfaBackupCodes, oidcProviders, orgs, passwordResets, users } from "@db/schema";
import type { User } from "@db/schema";
import { cookieOf, type TrpcContext } from "../context";
import {
  clearCookieHeader,
  clearLegacyCookieHeader,
  evictUserCacheForUser,
  hashPassword,
  isSecureReq,
  NO_PASSWORD,
  revokeSession,
  revokeSessionsOf,
  tokenHash,
  verifyPassword,
} from "../lib/auth";
import {
  MfaNotConfiguredError,
  encryptSecret,
  generateBackupCodes,
  generateTotpSecret,
  hashBackupCode,
  looksLikeBackupCode,
  mfaConfigured,
  mfaPending,
  totpKeyUri,
  verifyTotp,
} from "../lib/totp";
import { mailMode, sendMail } from "../lib/mailer";
import { parseDomains } from "../auth/oidc";
import { attempt, attemptKeys, clearLoginFailures, DEVICE_COOKIE, inTurn, isKnownDevice } from "../auth/login-limits";
import { recordSignIn, signIn } from "../auth/sign-in";

export const passwordInput = z.string().min(8).max(128);
const mfaCode = z.string().min(6).max(16);

const RESET_TTL_MS = 60 * 60_000;
/** Mails to one account within the lifetime of a link. */
const RESET_MAX = 3;

/** A link may be mailed only when the server knows its own address: taken from
 *  the request, it would be whatever the sender of the request wrote there. */
const canMailLinks = () => mailMode() !== "none" && Boolean(process.env.PUBLIC_URL?.trim());

/** Guards every MFA procedure: without an encryption key MFA is unusable. */
function assertMfaConfigured(): void {
  if (!mfaConfigured()) {
    throw new TRPCError({
      code: "PRECONDITION_FAILED",
      message: "This server is not set up for two-factor sign-in (MFA_ENCRYPTION_KEY is missing)",
    });
  }
}

function mfaGuardError(e: unknown): never {
  if (e instanceof MfaNotConfiguredError) {
    throw new TRPCError({ code: "PRECONDITION_FAILED", message: e.message });
  }
  throw e;
}

/** Constant-time hash comparison (sha256 hex → 32-byte buffers). */
function hashEq(a: string, b: string): boolean {
  const ba = Buffer.from(a, "hex");
  const bb = Buffer.from(b, "hex");
  return ba.length === bb.length && crypto.timingSafeEqual(ba, bb);
}

/** The account as it is now: the session's copy may be half a minute old,
 *  which is long enough to use a one-time code twice. */
async function fresh(id: number): Promise<User> {
  const [row] = await getDb().select().from(users).where(eq(users.id, id)).limit(1);
  if (!row) throw new TRPCError({ code: "UNAUTHORIZED", message: "Sign in first" });
  return row;
}

const keysOf = (ctx: TrpcContext, email: string) =>
  attemptKeys(email, ctx.ip, isKnownDevice(cookieOf(ctx.req, DEVICE_COOKIE), email));

/** The password once more, for what an open session alone must not be enough
 *  for. A wrong one counts like a wrong one at the sign-in. */
async function assertPassword(ctx: TrpcContext, user: User, password: string): Promise<void> {
  if (user.passwordHash === NO_PASSWORD) {
    throw new TRPCError({ code: "BAD_REQUEST", message: "This account has no password: it signs in through its organization" });
  }
  const right = await attempt(keysOf(ctx, user.email), async () => (await verifyPassword(password, user.passwordHash)) || null);
  if (!right) throw new TRPCError({ code: "BAD_REQUEST", message: "The current password is wrong" });
}

/** Is it the code the app on the phone shows? Used up with that: the same six
 *  digits must not open a second door within their half minute. */
async function useCode(user: User, code: string): Promise<true | null> {
  if (!user.totpSecretEnc) return null;
  const step = await verifyTotp(user.totpSecretEnc, code, user.totpLastStep).catch(mfaGuardError);
  if (step === null) return null;
  const [used] = await getDb()
    .update(users)
    .set({ totpLastStep: step })
    .where(and(eq(users.id, user.id), or(isNull(users.totpLastStep), lt(users.totpLastStep, step))));
  return used.affectedRows === 1 || null;
}

/** How many are left, when it is one of theirs that has not been used. */
async function useBackupCode(userId: number, code: string): Promise<number | null> {
  if (!looksLikeBackupCode(code)) return null;
  const db = getDb();
  const hash = hashBackupCode(code);
  const unused = await db
    .select({ id: mfaBackupCodes.id, codeHash: mfaBackupCodes.codeHash })
    .from(mfaBackupCodes)
    .where(and(eq(mfaBackupCodes.userId, userId), isNull(mfaBackupCodes.usedAt)));
  const match = unused.find((c) => hashEq(c.codeHash, hash));
  if (!match) return null;
  const [used] = await db
    .update(mfaBackupCodes)
    .set({ usedAt: new Date() })
    .where(and(eq(mfaBackupCodes.id, match.id), isNull(mfaBackupCodes.usedAt)));
  return used.affectedRows === 1 ? unused.length - 1 : null;
}

/** A code of the authenticator app, for what a session alone is not enough for. */
async function assertCode(ctx: TrpcContext, user: User, code: string): Promise<void> {
  if (user.totpEnabled !== 1 || !user.totpSecretEnc) {
    throw new TRPCError({ code: "BAD_REQUEST", message: "Two-factor sign-in is not on" });
  }
  if (!(await attempt(keysOf(ctx, user.email), () => useCode(user, code)))) {
    throw new TRPCError({ code: "BAD_REQUEST", message: "Invalid code — check your authenticator app" });
  }
}

async function newBackupCodes(userId: number): Promise<string[]> {
  const db = getDb();
  await db.delete(mfaBackupCodes).where(eq(mfaBackupCodes.userId, userId));
  const { raw, hashes } = generateBackupCodes();
  await db.insert(mfaBackupCodes).values(hashes.map((codeHash) => ({ userId, codeHash })));
  return raw;
}

async function letIn(ctx: TrpcContext, user: User, embedded: boolean, procedure: string, note?: string) {
  const { token, cookies } = await signIn(ctx, user, { procedure, note });
  for (const c of cookies) ctx.resHeaders.append("set-cookie", c);
  await clearLoginFailures(keysOf(ctx, user.email));
  // In the body only for a page inside somebody else's page, which gets no
  // cookies: whatever a script can read, a stranger's script can read too.
  return { mfaRequired: false as const, token: embedded ? token : null };
}

const embeddedInput = z.boolean().default(false);

export const authRouter = createRouter({
  login: publicQuery
    .input(z.object({ email: z.string().email().max(255), password: z.string().min(1).max(128), embedded: embeddedInput }))
    .mutation(async ({ input, ctx }) => {
      const email = input.email.toLowerCase();
      const user = await attempt(keysOf(ctx, email), async () => {
        const [row] = await getDb().select().from(users).where(eq(users.email, email)).limit(1);
        // Also for an address without an account: the time must not tell.
        const right = await verifyPassword(input.password, row?.passwordHash);
        if (row && right) return row;
        await recordSignIn(ctx, row ?? { email }, "auth.login", row ? "FAILED: wrong password" : "FAILED: no such account");
        return null;
      });
      if (!user) throw new TRPCError({ code: "UNAUTHORIZED", message: "Invalid email or password" });
      if (user.disabled !== 0) {
        await recordSignIn(ctx, user, "auth.login", "FAILED: the account is disabled");
        throw new TRPCError({ code: "FORBIDDEN", message: "This account is disabled. Ask your administrator" });
      }
      // audit #23: TOTP enabled → step 2. NO session is created here; the
      // client must complete auth.loginMfa with the pendingToken (5 min TTL,
      // single-use, max 5 attempts — see api/lib/totp.ts).
      if (user.totpEnabled === 1 && user.totpSecretEnc) {
        const pendingToken = await mfaPending.create(user.id);
        return { mfaRequired: true as const, pendingToken };
      }
      return letIn(ctx, user, input.embedded, "auth.login");
    }),

  // audit #23: step 2 of the login challenge — 6-digit TOTP or a backup code
  // (xxxx-xxxx). The pending token is single-use and dies after 5 failures;
  // the failures also count against the account, or whoever has the password
  // could ask for a new token every five guesses until a code fits.
  loginMfa: publicQuery
    .input(z.object({ pendingToken: z.string().min(32).max(128), code: mfaCode, embedded: embeddedInput }))
    .mutation(async ({ input, ctx }) => {
      const pending = await mfaPending.peek(input.pendingToken);
      // PRECONDITION_FAILED: back to the password. A wrong code is UNAUTHORIZED.
      const expired = () => new TRPCError({ code: "PRECONDITION_FAILED", message: "The time for the code is over — sign in again" });
      if (!pending) throw expired();
      const [user] = await getDb().select().from(users).where(eq(users.id, pending.userId)).limit(1);
      if (!user || user.disabled !== 0) throw expired();
      const how = await attempt(keysOf(ctx, user.email), async () => {
        if (user.totpEnabled !== 1) return null;
        if (await useCode(user, input.code)) return "authenticator app";
        const left = await useBackupCode(user.id, input.code);
        return left === null ? null : `backup code, ${left} left`;
      });
      if (how === null) {
        const f = await mfaPending.fail(input.pendingToken);
        await recordSignIn(ctx, user, "auth.loginMfa", `FAILED: invalid MFA code (attempt ${Math.max(f.attempts, 1)})`);
        throw f.destroyed
          ? new TRPCError({ code: "PRECONDITION_FAILED", message: "Too many failed attempts — sign in again" })
          : new TRPCError({ code: "UNAUTHORIZED", message: "Invalid code" });
      }
      // Someone else consumed the token between the code check and here, or it
      // expired. Single use means the DELETE authorises the login, so a miss
      // must fail rather than proceed.
      if (!(await mfaPending.consume(input.pendingToken))) throw expired();
      return letIn(ctx, user, input.embedded, "auth.loginMfa", how);
    }),

  logout: publicQuery.mutation(async ({ ctx }) => {
    if (ctx.sessionToken) await revokeSession(ctx.sessionToken);
    if (ctx.user) await recordSignIn(ctx, ctx.user, "auth.logout", "OK");
    const secure = isSecureReq(ctx.req);
    if (secure) ctx.resHeaders.append("set-cookie", clearLegacyCookieHeader());
    ctx.resHeaders.append("set-cookie", clearCookieHeader(secure));
    return { ok: true };
  }),

  me: publicQuery.query(({ ctx }) => {
    // authRequired lets the SPA distinguish "anonymous, login required" from
    // "open demo mode" (AUTH_REQUIRED=false) where no login screen applies.
    const authRequired = process.env.AUTH_REQUIRED !== "false";
    const u = ctx.user;
    if (!u) return { authRequired, user: null };
    return {
      authRequired,
      user: {
        id: u.id,
        email: u.email,
        name: u.name,
        role: u.role,
        orgId: u.orgId,
        /** Looks at the whole platform just now. */
        isSuperadmin: u.isSuperadmin,
        /** May look at the whole platform. */
        platformAdmin: u.platformAdmin,
        /** Signed in by one organisation, for that organisation. */
        limited: u.limited,
        pending: u.pending,
        hasPassword: u.passwordHash !== NO_PASSWORD,
      },
    };
  }),

  // What the sign-in screen offers. Providers of one organisation are shown to
  // people whose address is one of theirs: a list of all of them would be a
  // list of who our customers are.
  signInOptions: publicQuery
    // The domain only: what a query is asked ends up in access logs.
    .input(z.object({ domain: z.string().max(255).optional() }))
    .query(async ({ input }) => {
      const domain = input.domain?.toLowerCase();
      const rows = await getDb()
        .select({ id: oidcProviders.id, name: oidcProviders.name, orgId: oidcProviders.orgId, allowedDomains: oidcProviders.allowedDomains })
        .from(oidcProviders)
        .where(eq(oidcProviders.enabled, true))
        .orderBy(oidcProviders.name);
      return {
        passwordReset: canMailLinks(),
        providers: rows
          .filter((p) => {
            const domains = parseDomains(p.allowedDomains);
            // Without a list there is nobody in particular to show it to; the
            // form asks for one now.
            return p.orgId === null || domains.length === 0 || (domain !== undefined && domains.includes(domain));
          })
          .map(({ id, name }) => ({ id, name })),
      };
    }),

  changePassword: account
    .input(z.object({ currentPassword: z.string().min(1).max(128), newPassword: passwordInput }))
    .mutation(async ({ input, ctx }) => {
      const user = await fresh(ctx.user.id);
      await assertPassword(ctx, user, input.currentPassword);
      if (input.newPassword === input.currentPassword) {
        throw new TRPCError({ code: "BAD_REQUEST", message: "Choose a password you have not used here before" });
      }
      await getDb()
        .update(users)
        .set({ passwordHash: await hashPassword(input.newPassword), mustChangePassword: false })
        .where(eq(users.id, user.id));
      // audit P1-10: a password change invalidates every OTHER session of
      // this user (stolen sessions must die immediately); the current session
      // is kept so the user isn't logged out of the tab that changed it.
      await revokeSessionsOf(user.id, ctx.sessionToken);
      return { ok: true };
    }),

  // ─── A forgotten password ──────────────────────────────────────────────────
  // The answer is the same for every address, and comes before anything is
  // looked up: neither its text nor its time tells who has an account.
  requestPasswordReset: publicQuery
    .input(z.object({ email: z.string().email().max(255) }))
    .mutation(({ input, ctx }) => {
      if (canMailLinks()) {
        const email = input.email.toLowerCase();
        // In turn: asked for a hundred times at once, it is still three mails.
        void inTurn(`reset:${email}`, () => mailResetLink(ctx, email)).catch((e) =>
          console.warn("[auth] password reset mail failed:", e instanceof Error ? e.message : e),
        );
      }
      return { ok: true };
    }),

  resetPassword: publicQuery
    .input(z.object({ token: z.string().min(32).max(128), password: passwordInput }))
    .mutation(async ({ input, ctx }) => {
      const db = getDb();
      const [row] = await db
        .select({ user: users })
        .from(passwordResets)
        .innerJoin(users, eq(passwordResets.userId, users.id))
        .where(
          and(
            eq(passwordResets.tokenHash, tokenHash(input.token)),
            isNull(passwordResets.usedAt),
            gt(passwordResets.expiresAt, new Date()),
          ),
        )
        .limit(1);
      if (!row || row.user.disabled !== 0) {
        throw new TRPCError({ code: "BAD_REQUEST", message: "This link has expired or was already used. Ask for a new one" });
      }
      const passwordHash = await hashPassword(input.password);
      // One link, one use: whoever marks it first sets the password.
      const [used] = await db
        .update(passwordResets)
        .set({ usedAt: new Date() })
        .where(and(eq(passwordResets.tokenHash, tokenHash(input.token)), isNull(passwordResets.usedAt)));
      if (used.affectedRows === 0) throw new TRPCError({ code: "CONFLICT", message: "This link was already used" });
      await db.update(users).set({ passwordHash, mustChangePassword: false }).where(eq(users.id, row.user.id));
      await db.delete(passwordResets).where(eq(passwordResets.userId, row.user.id));
      await revokeSessionsOf(row.user.id);
      await clearLoginFailures([...attemptKeys(row.user.email, null), ...attemptKeys(row.user.email, null, true)]);
      await recordSignIn(ctx, row.user, "auth.resetPassword", "OK: new password through a mailed link");
      return { email: row.user.email };
    }),

  // ─── audit #23: the second factor ──────────────────────────────────────────
  mfaStatus: account.query(async ({ ctx }) => {
    const db = getDb();
    const codes = await db
      .select({ id: mfaBackupCodes.id })
      .from(mfaBackupCodes)
      .where(and(eq(mfaBackupCodes.userId, ctx.user.id), isNull(mfaBackupCodes.usedAt)));
    const [org] = ctx.user.orgId === null ? [] : await db.select({ requireMfa: orgs.requireMfa }).from(orgs).where(eq(orgs.id, ctx.user.orgId)).limit(1);
    return {
      enabled: ctx.user.totpEnabled === 1,
      backupCodesLeft: codes.length,
      serverConfigured: mfaConfigured(),
      required: process.env.MFA_REQUIRED === "true" || org?.requireMfa === true,
    };
  }),

  // Step 1 of setup: store the ENCRYPTED secret (totp_enabled stays 0 until
  // the user proves possession with a valid code) and hand back QR + manual
  // key. With the password: in somebody else's hands an open session would
  // otherwise be enough to lock its owner out. And not over a working second
  // factor, which would be gone the moment this starts.
  mfaSetupBegin: account.input(z.object({ password: z.string().min(1).max(128) })).mutation(async ({ ctx, input }) => {
    assertMfaConfigured();
    const user = await fresh(ctx.user.id);
    if (user.totpEnabled === 1) {
      throw new TRPCError({ code: "BAD_REQUEST", message: "Two-factor sign-in is already on. Turn it off first to move it to another phone" });
    }
    await assertPassword(ctx, user, input.password);
    const secret = generateTotpSecret();
    await getDb().update(users).set({ totpSecretEnc: encryptSecret(secret) }).where(eq(users.id, user.id));
    evictUserCacheForUser(user.id);
    const otpauthUrl = totpKeyUri(user.email, secret);
    const qrDataUrl = await QRCode.toDataURL(otpauthUrl, { margin: 1, width: 220 });
    return { secret, otpauthUrl, qrDataUrl };
  }),

  // Step 2: verify a code against the pending secret → enable + issue 8
  // single-use backup codes (replacing any old ones). Raw codes shown ONCE.
  mfaSetupConfirm: account.input(z.object({ code: mfaCode })).mutation(async ({ input, ctx }) => {
    assertMfaConfigured();
    const user = await fresh(ctx.user.id);
    if (user.totpEnabled === 1) throw new TRPCError({ code: "BAD_REQUEST", message: "Two-factor sign-in is already on" });
    if (!user.totpSecretEnc) throw new TRPCError({ code: "BAD_REQUEST", message: "Start turning it on first" });
    await assertCode(ctx, { ...user, totpEnabled: 1 }, input.code);
    await getDb().update(users).set({ totpEnabled: 1 }).where(eq(users.id, user.id));
    const backupCodes = await newBackupCodes(user.id);
    evictUserCacheForUser(user.id);
    return { backupCodes };
  }),

  // Disable requires BOTH the password and a current TOTP code — a hijacked
  // session alone can't strip the account's second factor.
  mfaDisable: account
    .input(z.object({ password: z.string().min(1).max(128), code: mfaCode }))
    .mutation(async ({ input, ctx }) => {
      assertMfaConfigured();
      const user = await fresh(ctx.user.id);
      await assertPassword(ctx, user, input.password);
      await assertCode(ctx, user, input.code);
      const db = getDb();
      await db.update(users).set({ totpEnabled: 0, totpSecretEnc: null }).where(eq(users.id, user.id));
      await db.delete(mfaBackupCodes).where(eq(mfaBackupCodes.userId, user.id));
      evictUserCacheForUser(user.id);
      return { ok: true };
    }),

  // Fresh set of 8 backup codes (old ones die immediately). Requires a TOTP code.
  mfaRegenerateBackup: account.input(z.object({ code: mfaCode })).mutation(async ({ input, ctx }) => {
    assertMfaConfigured();
    const user = await fresh(ctx.user.id);
    await assertCode(ctx, user, input.code);
    return { backupCodes: await newBackupCodes(user.id) };
  }),
});

async function mailResetLink(from: TrpcContext, email: string): Promise<void> {
  const db = getDb();
  const [user] = await db.select().from(users).where(eq(users.email, email)).limit(1);
  if (!user || user.disabled !== 0) return;
  if (user.passwordHash === NO_PASSWORD) {
    await sendMail({
      to: [email],
      subject: "Signing in to VoltTrade Cloud",
      text: "Somebody asked for a new password for this address. Your account has none: you sign in through your organization.",
    });
    return;
  }
  const now = Date.now();
  await db.delete(passwordResets).where(lt(passwordResets.expiresAt, new Date(now)));
  const outstanding = await db.select({ id: passwordResets.id }).from(passwordResets).where(eq(passwordResets.userId, user.id));
  if (outstanding.length >= RESET_MAX) return;
  const token = crypto.randomBytes(32).toString("hex");
  await db.insert(passwordResets).values({ userId: user.id, tokenHash: tokenHash(token), expiresAt: new Date(now + RESET_TTL_MS) });
  // Behind a #: browsers do not send that part, so it stays out of every log.
  const link = `${new URL(process.env.PUBLIC_URL!.trim()).origin}/reset#${token}`;
  await sendMail({
    to: [email],
    subject: "A new password for VoltTrade Cloud",
    text:
      `Somebody asked for a new password for this address. To choose one, open:\n\n${link}\n\n` +
      `The link works once, for an hour. If it was not you, there is nothing to do: your password stays as it is.`,
  });
  await recordSignIn(from, user, "auth.requestPasswordReset", "OK: link mailed");
}
