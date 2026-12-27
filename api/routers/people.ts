// The people of an organisation: who belongs to it, as what, and how they get
// in. The rules about whose account may be touched: api/auth/accounts.ts.
import { z } from "zod";
import { and, desc, eq, inArray, sql } from "drizzle-orm";
import { TRPCError } from "@trpc/server";
import { ROLES } from "@contracts/roles";
import { admin, createRouter, publicQuery, superadmin, type AuditNote } from "../middleware";
import { getDb } from "../queries/connection";
import { isDuplicateKey } from "../queries/errors";
import { mfaBackupCodes, orgInvites, orgMemberships, orgs, users } from "@db/schema";
import {
  accountFacts,
  isOnlyAdmin,
  legacyRole,
  removeMembership,
  setMembership,
  settleHome,
  whyNotManage,
  type AccountFacts,
} from "../auth/accounts";
import { isPlatformAdmin, type SessionUser } from "../auth/acting";
import { recordSignIn } from "../auth/sign-in";
import { hashPassword, NO_PASSWORD, publicOrigin, revokeSessionsOf } from "../lib/auth";
import { sendMail } from "../lib/mailer";
import { isSuper } from "../lib/org-scope";
import { INVITE_TTL_DAYS, inviteExpiryFrom, inviteState, inviteTokenHash, newInviteToken } from "../orgs/invites";
import { passwordInput } from "./auth";

const role = z.enum(ROLES);
const refuse = (message: string) => new TRPCError({ code: "FORBIDDEN", message });

/** The organisation a change is about: one's own, or the one a platform
 *  administrator names. */
async function orgFor(user: SessionUser | null, named: number | undefined): Promise<number> {
  const orgId = named ?? user?.orgId ?? null;
  if (orgId === null) throw new TRPCError({ code: "BAD_REQUEST", message: "Say which organization" });
  if (!isSuper(user) && orgId !== user!.orgId) throw refuse("You may only manage your own organization");
  const [org] = await getDb().select({ id: orgs.id }).from(orgs).where(eq(orgs.id, orgId)).limit(1);
  if (!org) throw new TRPCError({ code: "NOT_FOUND", message: "Organization not found" });
  return orgId;
}

/** Somebody the caller can see at all; everybody else does not exist. */
async function personFor(ctx: { user: SessionUser | null; audit: AuditNote }, id: number): Promise<AccountFacts> {
  const person = await accountFacts(id);
  if (!person || (!isSuper(ctx.user) && !person.orgIds.includes(ctx.user!.orgId ?? -1))) {
    throw new TRPCError({ code: "NOT_FOUND", message: "There is no such person in your organization" });
  }
  ctx.audit.note = person.email;
  ctx.audit.orgId = person.orgIds.at(0) ?? null;
  return person;
}

/** …and whose account they may decide about. Never their own: that is what
 *  the account page is for, and there it asks for the password. */
async function managedFor(ctx: { user: SessionUser | null; audit: AuditNote }, id: number): Promise<AccountFacts> {
  const person = await personFor(ctx, id);
  if (person.id === ctx.user?.id) throw refuse("This is your own account: change it under your name");
  const why = whyNotManage(ctx.user, person);
  if (why) throw refuse(why);
  return person;
}

export const peopleRouter = createRouter({
  list: admin.query(async ({ ctx }) => {
    const db = getDb();
    const whole = isSuper(ctx.user);
    const orgId = ctx.user?.orgId ?? -1;
    const here = whole
      ? null
      : (await db.select({ id: orgMemberships.userId }).from(orgMemberships).where(eq(orgMemberships.orgId, orgId))).map((m) => m.id);
    if (here?.length === 0) return [];
    const [people, memberships] = await Promise.all([
      db
        .select({
          id: users.id,
          email: users.email,
          name: users.name,
          disabled: users.disabled,
          isSuperadmin: users.isSuperadmin,
          totpEnabled: users.totpEnabled,
          passwordHash: users.passwordHash,
          mustChangePassword: users.mustChangePassword,
          lastSignInAt: users.lastSignInAt,
          createdAt: users.createdAt,
        })
        .from(users)
        .where(here ? inArray(users.id, here) : undefined)
        .orderBy(users.name, users.id),
      db
        .select({ userId: orgMemberships.userId, orgId: orgMemberships.orgId, role: orgMemberships.role, orgName: orgs.name })
        .from(orgMemberships)
        .innerJoin(orgs, eq(orgMemberships.orgId, orgs.id))
        .where(here ? inArray(orgMemberships.userId, here) : undefined)
        .orderBy(orgs.name),
    ]);
    return people.map(({ passwordHash, isSuperadmin, disabled, totpEnabled, ...p }) => {
      const all = memberships.filter((m) => m.userId === p.id);
      const platformAdmin = isPlatformAdmin({ isSuperadmin });
      return {
        ...p,
        platformAdmin,
        disabled: disabled !== 0,
        mfa: totpEnabled === 1,
        hasPassword: passwordHash !== NO_PASSWORD,
        // Which other customers somebody works for is not the business of this one.
        memberships: all.filter((m) => whole || m.orgId === orgId).map((m) => ({ orgId: m.orgId, orgName: m.orgName, role: m.role })),
        /** May the caller reset their password, or switch the account off? */
        managed: p.id !== ctx.user?.id && whyNotManage(ctx.user, { platformAdmin, orgIds: all.map((m) => m.orgId) }) === null,
      };
    });
  }),

  create: admin
    .input(
      z.object({
        email: z.string().email().max(255),
        name: z.string().trim().min(1).max(255),
        /** To get in with once: they choose their own then. */
        password: passwordInput,
        role: role.default("viewer"),
        orgId: z.number().optional(),
      }),
    )
    .mutation(async ({ ctx, input }) => {
      const orgId = await orgFor(ctx.user, input.orgId);
      ctx.audit.orgId = orgId;
      try {
        const [{ id }] = await getDb()
          .insert(users)
          .values({
            email: input.email.toLowerCase(),
            name: input.name,
            passwordHash: await hashPassword(input.password),
            mustChangePassword: true,
            role: legacyRole(input.role),
            orgId,
          })
          .$returningId();
        await setMembership(id, orgId, input.role);
        return { id };
      } catch (e) {
        if (!isDuplicateKey(e)) throw e;
        throw new TRPCError({ code: "CONFLICT", message: "Somebody with this address already has an account. Invite them instead" });
      }
    }),

  setRole: admin
    .input(z.object({ userId: z.number(), orgId: z.number().optional(), role }))
    .mutation(async ({ ctx, input }) => {
      const orgId = await orgFor(ctx.user, input.orgId);
      const person = await personFor(ctx, input.userId);
      ctx.audit.orgId = orgId;
      // A platform administrator may also bring somebody in this way; everybody
      // else invites, and is accepted.
      if (!person.orgIds.includes(orgId) && !isSuper(ctx.user)) throw refuse("This person does not belong to your organization");
      if (person.platformAdmin && ctx.user && !ctx.user.platformAdmin) throw refuse("This is a platform administrator's account");
      if (input.role !== "admin" && !ctx.user?.platformAdmin && (await isOnlyAdmin(orgId, person.id))) {
        throw new TRPCError({ code: "BAD_REQUEST", message: "Make somebody else an administrator first: the organization would be left without one" });
      }
      const [before] = await getDb()
        .select({ role: orgMemberships.role })
        .from(orgMemberships)
        .where(and(eq(orgMemberships.userId, person.id), eq(orgMemberships.orgId, orgId)))
        .limit(1);
      ctx.audit.note = `${person.email}: ${before?.role ?? "nobody"} → ${input.role}`;
      await setMembership(person.id, orgId, input.role);
      return { ok: true };
    }),

  setDisabled: admin.input(z.object({ userId: z.number(), disabled: z.boolean() })).mutation(async ({ ctx, input }) => {
    const person = await managedFor(ctx, input.userId);
    await getDb().update(users).set({ disabled: input.disabled ? 1 : 0 }).where(eq(users.id, person.id));
    await revokeSessionsOf(person.id);
    return { ok: true };
  }),

  /** A password to get in with once, for somebody who forgot theirs. */
  resetPassword: admin.input(z.object({ userId: z.number(), password: passwordInput })).mutation(async ({ ctx, input }) => {
    const person = await managedFor(ctx, input.userId);
    await getDb()
      .update(users)
      .set({ passwordHash: await hashPassword(input.password), mustChangePassword: true })
      .where(eq(users.id, person.id));
    await revokeSessionsOf(person.id);
    return { ok: true };
  }),

  /** For a lost phone with no backup codes left. */
  resetMfa: admin.input(z.object({ userId: z.number() })).mutation(async ({ ctx, input }) => {
    const person = await managedFor(ctx, input.userId);
    const db = getDb();
    await db.update(users).set({ totpEnabled: 0, totpSecretEnc: null }).where(eq(users.id, person.id));
    await db.delete(mfaBackupCodes).where(eq(mfaBackupCodes.userId, person.id));
    await revokeSessionsOf(person.id);
    return { ok: true };
  }),

  /** Out of the organisation. The account stays: it may belong to others. */
  remove: admin.input(z.object({ userId: z.number(), orgId: z.number().optional() })).mutation(async ({ ctx, input }) => {
    const orgId = await orgFor(ctx.user, input.orgId);
    const person = await personFor(ctx, input.userId);
    ctx.audit.orgId = orgId;
    if (person.id === ctx.user?.id) throw new TRPCError({ code: "BAD_REQUEST", message: "You cannot remove yourself" });
    await removeMembership(person.id, orgId);
    return { ok: true };
  }),

  /** Looks after the whole platform, or no longer does. */
  setPlatformAdmin: superadmin.input(z.object({ userId: z.number(), platformAdmin: z.boolean() })).mutation(async ({ ctx, input }) => {
    const person = await personFor(ctx, input.userId);
    if (person.id === ctx.user?.id) throw refuse("Ask another platform administrator: nobody takes this away from themselves");
    ctx.audit.note = `${person.email}: platform administrator ${input.platformAdmin ? "yes" : "no"}`;
    // Everybody's business, so not in the record of their organisation.
    ctx.audit.orgId = null;
    await getDb()
      .update(users)
      // Versions before 0046 look at the role as well.
      .set({ isSuperadmin: input.platformAdmin, ...(input.platformAdmin ? { role: "admin" as const } : {}) })
      .where(eq(users.id, person.id));
    await settleHome(person.id);
    await revokeSessionsOf(person.id);
    return { ok: true };
  }),

  // ─── Invitations ───────────────────────────────────────────────────────────
  // How somebody comes in without anybody typing a password for them and
  // sending it over chat — and the only way for somebody who has an account.
  invites: admin.query(async ({ ctx }) => {
    // No token, not even hashed: the list is a management view, and a hash is
    // still the thing an offline attack starts from.
    const rows = await getDb()
      .select({
        id: orgInvites.id,
        orgId: orgInvites.orgId,
        orgName: orgs.name,
        email: orgInvites.email,
        role: orgInvites.role,
        expiresAt: orgInvites.expiresAt,
        acceptedAt: orgInvites.acceptedAt,
        revokedAt: orgInvites.revokedAt,
        createdAt: orgInvites.createdAt,
      })
      .from(orgInvites)
      .leftJoin(orgs, eq(orgInvites.orgId, orgs.id))
      .where(isSuper(ctx.user) ? undefined : eq(orgInvites.orgId, ctx.user!.orgId ?? -1))
      .orderBy(desc(orgInvites.createdAt), desc(orgInvites.id))
      .limit(100);
    return rows.map((r) => ({ ...r, state: inviteState(r) }));
  }),

  invite: admin
    .input(z.object({ email: z.string().email().max(255), role: role.default("viewer"), orgId: z.number().optional() }))
    .mutation(async ({ ctx, input }) => {
      const orgId = await orgFor(ctx.user, input.orgId);
      ctx.audit.orgId = orgId;
      const db = getDb();
      const email = input.email.toLowerCase();
      const [already] = await db
        .select({ id: orgMemberships.id })
        .from(orgMemberships)
        .innerJoin(users, eq(orgMemberships.userId, users.id))
        .where(and(eq(users.email, email), eq(orgMemberships.orgId, orgId)))
        .limit(1);
      if (already) throw new TRPCError({ code: "CONFLICT", message: "That person already belongs to this organization" });
      const token = newInviteToken();
      const expiresAt = inviteExpiryFrom();
      const [{ id }] = await db
        .insert(orgInvites)
        .values({ orgId, email, role: input.role, tokenHash: inviteTokenHash(token), invitedBy: ctx.user?.id ?? null, expiresAt })
        .$returningId();
      // Behind a #: browsers do not send that part, so it stays out of every log.
      const link = `${publicOrigin(ctx.req)}/invite#${token}`;
      // Mailed when mail is configured, and ALWAYS returned: an installation
      // without it must still be able to invite somebody, by handing the link
      // over through whatever channel it has.
      const [org] = await db.select({ name: orgs.name }).from(orgs).where(eq(orgs.id, orgId)).limit(1);
      const emailed = await sendMail({
        to: [email],
        subject: `You have been invited to ${org.name}`,
        text:
          `You have been invited to join ${org.name} on VoltTrade Cloud as ${input.role}.\n\n` +
          `Open this link to accept: ${link}\n\nThe invitation expires on ${expiresAt.toISOString()}.`,
      }).then(
        (sent) => sent.transport === "smtp",
        (e) => {
          console.warn("[invite] could not send mail:", e instanceof Error ? e.message : e);
          return false;
        },
      );
      // Shown exactly once, like an API key.
      return { id, link, expiresAt, ttlDays: INVITE_TTL_DAYS, emailed };
    }),

  revokeInvite: admin.input(z.object({ id: z.number() })).mutation(async ({ ctx, input }) => {
    const db = getDb();
    const [row] = await db
      .select({ orgId: orgInvites.orgId, email: orgInvites.email })
      .from(orgInvites)
      .where(eq(orgInvites.id, input.id))
      .limit(1);
    if (!row || (!isSuper(ctx.user) && row.orgId !== ctx.user!.orgId)) {
      throw new TRPCError({ code: "NOT_FOUND", message: "Invite not found" });
    }
    ctx.audit.note = row.email;
    ctx.audit.orgId = row.orgId;
    await db.update(orgInvites).set({ revokedAt: new Date() }).where(eq(orgInvites.id, input.id));
    return { ok: true };
  }),

  /** What the page behind the link shows. Whoever has the link was meant to
   *  see this much: which address, which organisation, and whether to sign in
   *  or to make an account. (A mutation only so that the token travels in the
   *  body: what a query is asked ends up in access logs.) */
  inviteInfo: publicQuery.input(z.object({ token: z.string().min(32).max(128) })).mutation(async ({ input }) => {
    const invite = await inviteOf(input.token);
    const [existing] = await getDb().select({ id: users.id }).from(users).where(eq(users.email, invite.email)).limit(1);
    return { email: invite.email, role: invite.role, orgName: invite.orgName, state: inviteState(invite), existingAccount: existing !== undefined };
  }),

  // Public: the person accepting may have no account yet, which is the whole
  // point. The token is the credential, and it is checked by HASH — the stored
  // value is not usable to accept anything.
  acceptInvite: publicQuery
    .input(
      z.object({
        token: z.string().min(32).max(128),
        name: z.string().trim().min(1).max(255).optional(),
        password: passwordInput.optional(),
      }),
    )
    .mutation(async ({ ctx, input }) => {
      const invite = await inviteOf(input.token);
      const state = inviteState(invite);
      if (state !== "usable") throw new TRPCError({ code: "BAD_REQUEST", message: `This invitation is ${state}` });
      const db = getDb();
      const [existing] = await db.select({ id: users.id }).from(users).where(eq(users.email, invite.email)).limit(1);
      // Somebody who has an account says yes themselves, signed in to it. The
      // link alone used to be enough, and whoever sends an invitation has the
      // link: they could make anybody a member of their organisation, and
      // through its own identity provider sign in as them.
      if (existing) {
        if (ctx.user?.id !== existing.id || ctx.user.limited) {
          throw new TRPCError({
            code: "UNAUTHORIZED",
            message: `Sign in as ${invite.email} with your own password first, then open the invitation again`,
          });
        }
        // Whoever gave them the password they still have could be the one signed in.
        if (ctx.user.pending === "password") throw refuse("Choose a new password first");
      } else if (!input.password || !input.name) {
        throw new TRPCError({ code: "BAD_REQUEST", message: "A name and password are required to create your account" });
      }
      // One invitation, one use, also when it is clicked twice.
      const [taken] = await db
        .update(orgInvites)
        .set({ acceptedAt: new Date() })
        .where(and(eq(orgInvites.id, invite.id), sql`${orgInvites.acceptedAt} is null and ${orgInvites.revokedAt} is null`));
      if (taken.affectedRows === 0) throw new TRPCError({ code: "CONFLICT", message: "This invitation was just used" });
      const userId =
        existing?.id ??
        (
          await db
            .insert(users)
            .values({
              email: invite.email,
              name: input.name!,
              passwordHash: await hashPassword(input.password!),
              role: legacyRole(invite.role),
              orgId: invite.orgId,
            })
            .$returningId()
        )[0].id;
      await setMembership(userId, invite.orgId, invite.role);
      await db.update(orgInvites).set({ acceptedUserId: userId }).where(eq(orgInvites.id, invite.id));
      await recordSignIn(
        ctx,
        { id: userId, email: invite.email, orgId: invite.orgId },
        "people.acceptInvite",
        `OK: ${existing ? "an existing account" : "a new account"} joined as ${invite.role}`,
      );
      // No session is created here: signing in is a separate act, with its own
      // limits and its second step where the organisation asks for one.
      return { email: invite.email, existingAccount: existing !== undefined };
    }),
});

/** One answer for a wrong token and for an invitation that never was: the
 *  endpoint is public, and a difference would help guessing. */
async function inviteOf(token: string) {
  const [row] = await getDb()
    .select({ invite: orgInvites, orgName: orgs.name })
    .from(orgInvites)
    .innerJoin(orgs, eq(orgInvites.orgId, orgs.id))
    .where(eq(orgInvites.tokenHash, inviteTokenHash(token)))
    .limit(1);
  if (!row) throw new TRPCError({ code: "NOT_FOUND", message: "This invitation is not valid" });
  return { ...row.invite, orgName: row.orgName };
}
