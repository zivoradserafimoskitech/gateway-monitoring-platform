// Organisations: which one somebody acts in, and — for platform administrators
// — making, exporting and deleting them, and giving them the hardware that
// arrived without one. Their people: ./people.
import { z } from "zod";
import { and, desc, eq, isNull, ne, sql } from "drizzle-orm";
import { TRPCError } from "@trpc/server";
import type { Role } from "@contracts/roles";
import { account, admin, createRouter, superadmin } from "../middleware";
import { env } from "../lib/env";
import { getDb } from "../queries/connection";
import {
  commands,
  dataExports,
  deviceRegistrations,
  gateways,
  meters,
  orgMemberships,
  orgs,
  sites,
} from "@db/schema";
import type { Gateway } from "@db/schema";
import { modelName } from "@contracts/profiles";
import { INVALID_UID, isGatewayUid } from "@contracts/topics";
import { ruleWatch } from "../alarms/rules";
import { DOWNLOAD_TTL_MIN, newDownloadToken } from "../orgs/export";
import { deletionDueAt, DELETION_GRACE_DAYS } from "../orgs/purge";
import { actInOrg, evictUserCache } from "../lib/auth";
import { mfaConfigured } from "../lib/totp";
import { fleetChanged } from "../ingest/fleet";
import { moveToOrg } from "../poller/direct-gateway";
import { isDuplicateKey } from "../queries/errors";
import { createOrg } from "../setup/seed";
import { assertRowOrg, assertSiteOf, isSuper, orgForNew, orgWhere } from "../lib/org-scope";

async function assertOrgExists(id: number): Promise<void> {
  const [org] = await getDb().select({ id: orgs.id }).from(orgs).where(eq(orgs.id, id)).limit(1);
  if (!org) throw new TRPCError({ code: "NOT_FOUND", message: "Organization not found" });
}

const gatewayTaken = () => new TRPCError({ code: "CONFLICT", message: "This gateway already belongs to an organization" });

/** A gateway that belonged to nobody, with those of its devices that did not
 *  either: they arrived through the same uplink. Returns how many. */
async function giveGateway(gateway: Gateway, orgId: number, siteId?: number | null): Promise<number> {
  const db = getDb();
  await db.update(gateways).set({ orgId, ...(siteId != null ? { siteId } : {}) }).where(eq(gateways.id, gateway.id));
  const [devices] = await db.update(meters).set({ orgId }).where(and(eq(meters.gatewayId, gateway.id), isNull(meters.orgId)));
  await db.update(commands).set({ orgId }).where(and(eq(commands.gatewayId, gateway.id), isNull(commands.orgId)));
  fleetChanged(); // what arrives is stored, and its alarms raised, for the owner
  return devices.affectedRows;
}

export const orgsRouter = createRouter({
  list: superadmin.query(async () => {
    const db = getDb();
    const per = async (table: typeof orgMemberships | typeof sites | typeof gateways | typeof meters) => {
      const rows = await db.select({ orgId: table.orgId, n: sql<number>`count(*)` }).from(table).groupBy(table.orgId);
      return new Map(rows.map((r) => [r.orgId, Number(r.n)]));
    };
    const [rows, people, places, boxes, devices] = await Promise.all([
      db.select().from(orgs).orderBy(orgs.id),
      per(orgMemberships),
      per(sites),
      per(gateways),
      per(meters),
    ]);
    return rows.map((o) => ({
      ...o,
      counts: {
        users: people.get(o.id) ?? 0,
        sites: places.get(o.id) ?? 0,
        gateways: boxes.get(o.id) ?? 0,
        devices: devices.get(o.id) ?? 0,
      },
    }));
  }),

  create: superadmin.input(z.object({ name: z.string().min(1).max(255) })).mutation(async ({ input }) => {
    const db = getDb();
    const existing = await db.select({ id: orgs.id }).from(orgs).where(eq(orgs.name, input.name)).limit(1);
    if (existing[0]) throw new TRPCError({ code: "CONFLICT", message: "Organization name already exists" });
    const id = await createOrg(db, input.name);
    ruleWatch.forgetRules();
    return { id };
  }),

  // ─── Which organisation somebody acts in ───────────────────────────────────
  /** Where the signed-in person may act, and where they do just now. NULL =
   *  a platform administrator looking at all of them. */
  myOrgs: account.query(async ({ ctx }) => {
    const db = getDb();
    const { user } = ctx;
    const activeOrgId = user.isSuperadmin ? null : user.orgId;
    if (user.platformAdmin) {
      const all = await db.select({ orgId: orgs.id, name: orgs.name }).from(orgs).orderBy(orgs.name);
      return { activeOrgId, orgs: all.map((o) => ({ ...o, role: "admin" as Role })) };
    }
    const mine = await db
      .select({ orgId: orgMemberships.orgId, name: orgs.name, role: orgMemberships.role })
      .from(orgMemberships)
      .innerJoin(orgs, eq(orgMemberships.orgId, orgs.id))
      .where(eq(orgMemberships.userId, user.id))
      .orderBy(orgs.name);
    // Signed in by one organisation: the others are none of its business.
    return { activeOrgId, orgs: user.limited ? mine.filter((o) => o.orgId === user.orgId) : mine };
  }),

  switchOrg: account.input(z.object({ orgId: z.number().nullable() })).mutation(async ({ ctx, input }) => {
    // NOT_FOUND rather than FORBIDDEN: which org ids exist is not something
    // a member of one tenant should be able to enumerate.
    const nowhere = () => new TRPCError({ code: "NOT_FOUND", message: "Organization not found" });
    const { user } = ctx;
    if (!ctx.sessionToken || user.limited) throw nowhere();
    if (input.orgId === null) {
      if (!user.platformAdmin) throw nowhere();
    } else {
      const [org] = await getDb()
        .select({ id: orgs.id, name: orgs.name, member: orgMemberships.id })
        .from(orgs)
        .leftJoin(orgMemberships, and(eq(orgMemberships.orgId, orgs.id), eq(orgMemberships.userId, user.id)))
        .where(eq(orgs.id, input.orgId))
        .limit(1);
      if (!org || (org.member === null && !user.platformAdmin)) throw nowhere();
      ctx.audit.note = org.name;
    }
    await actInOrg(ctx.sessionToken, input.orgId);
    return { orgId: input.orgId };
  }),

  /** How the people of the organisation have to sign in. */
  signInPolicy: admin.query(async ({ ctx }) => {
    const orgId = ctx.user?.orgId ?? null;
    const [org] = orgId === null ? [] : await getDb().select({ requireMfa: orgs.requireMfa }).from(orgs).where(eq(orgs.id, orgId)).limit(1);
    return {
      requireMfa: org?.requireMfa ?? false,
      /** Set for the whole platform, by its settings. */
      requiredByPlatform: process.env.MFA_REQUIRED === "true",
      available: mfaConfigured(),
    };
  }),

  setRequireMfa: admin.input(z.object({ required: z.boolean() })).mutation(async ({ ctx, input }) => {
    const orgId = ctx.user?.orgId ?? null;
    if (orgId === null) throw new TRPCError({ code: "BAD_REQUEST", message: "Choose an organization first" });
    if (input.required && !mfaConfigured()) {
      throw new TRPCError({ code: "PRECONDITION_FAILED", message: "This server is not set up for two-factor sign-in (MFA_ENCRYPTION_KEY is missing)" });
    }
    ctx.audit.orgId = orgId;
    await getDb().update(orgs).set({ requireMfa: input.required }).where(eq(orgs.id, orgId));
    evictUserCache();
    return { ok: true };
  }),

  // ─── §9.14: retention, export and deletion ─────────────────────────────────
  // Retention was one global number, which cannot serve two tenants at once:
  // one under a regulator requiring five years of interval data and one who
  // wants nothing kept past a month are both reasonable.
  setRetention: superadmin
    .input(
      z.object({
        orgId: z.number(),
        // null clears the override and returns the org to the deployment
        // default, which is what every org has until somebody sets one.
        telemetryRawDays: z.number().int().min(1).max(3650).nullable(),
      }),
    )
    .mutation(async ({ input }) => {
      const db = getDb();
      const o = await db.select({ id: orgs.id }).from(orgs).where(eq(orgs.id, input.orgId)).limit(1);
      if (!o[0]) throw new TRPCError({ code: "NOT_FOUND", message: "Organization not found" });
      await db
        .update(orgs)
        .set({ telemetryRawDays: input.telemetryRawDays })
        .where(eq(orgs.id, input.orgId));
      return { ok: true, defaultDays: env.telemetryRawDays };
    }),

  // An admin may export their OWN org; a superadmin may export any. Export is
  // a read of data the caller can already see, so it is not superadmin-only —
  // making it so would mean every "give us our data" request routes through
  // whoever holds the platform account.
  exports: admin.query(async ({ ctx }) => {
    const db = getDb();
    const where = isSuper(ctx.user) ? undefined : eq(dataExports.orgId, ctx.user!.orgId ?? -1);
    const rows = await db
      .select({
        id: dataExports.id,
        orgId: dataExports.orgId,
        status: dataExports.status,
        includeTelemetry: dataExports.includeTelemetry,
        rangeFrom: dataExports.rangeFrom,
        rangeTo: dataExports.rangeTo,
        sizeBytes: dataExports.sizeBytes,
        rowCounts: dataExports.rowCounts,
        error: dataExports.error,
        createdAt: dataExports.createdAt,
        completedAt: dataExports.completedAt,
        expiresAt: dataExports.expiresAt,
      })
      .from(dataExports)
      .where(where)
      .orderBy(desc(dataExports.createdAt), desc(dataExports.id))
      .limit(50);
    return rows;
  }),

  requestExport: admin
    .input(
      z.object({
        orgId: z.number().optional(),
        includeTelemetry: z.boolean().default(false),
        rangeFrom: z.date().optional(),
        rangeTo: z.date().optional(),
      }),
    )
    .mutation(async ({ ctx, input }) => {
      const orgId = input.orgId ?? ctx.user?.orgId ?? null;
      if (orgId === null) throw new TRPCError({ code: "BAD_REQUEST", message: "Choose an organization first" });
      if (!isSuper(ctx.user) && orgId !== (ctx.user?.orgId ?? -1)) {
        throw new TRPCError({ code: "FORBIDDEN", message: "You may only export your own organization" });
      }
      if (input.includeTelemetry && (!input.rangeFrom || !input.rangeTo)) {
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: "Choose from when to when the measurements are exported",
        });
      }
      if (input.rangeFrom && input.rangeTo && input.rangeTo <= input.rangeFrom) {
        throw new TRPCError({ code: "BAD_REQUEST", message: "The end must be after the beginning" });
      }
      const db = getDb();
      // One build at a time per org. Two concurrent exports of the same tenant
      // are the same file twice, and the second only slows the first down.
      const inflight = await db
        .select({ id: dataExports.id })
        .from(dataExports)
        .where(and(eq(dataExports.orgId, orgId), sql`${dataExports.status} in ('pending','running')`))
        .limit(1);
      if (inflight[0]) {
        throw new TRPCError({ code: "CONFLICT", message: "An export for this organization is already being built" });
      }
      const res = await db
        .insert(dataExports)
        .values({
          orgId,
          requestedBy: ctx.user?.id ?? null,
          includeTelemetry: input.includeTelemetry,
          rangeFrom: input.rangeFrom ?? null,
          rangeTo: input.rangeTo ?? null,
        })
        .$returningId();
      return { id: res[0].id };
    }),

  // Issues a fresh, short-lived link. The token travels in a URL, and URLs end
  // up in proxy logs and browser history, so it expires in minutes and is
  // re-issued on demand rather than being stored as a permanent address.
  exportLink: admin.input(z.object({ id: z.number() })).mutation(async ({ ctx, input }) => {
    const db = getDb();
    const rows = await db
      .select({ id: dataExports.id, orgId: dataExports.orgId, status: dataExports.status })
      .from(dataExports)
      .where(eq(dataExports.id, input.id))
      .limit(1);
    const row = rows[0];
    if (!row) throw new TRPCError({ code: "NOT_FOUND", message: "Export not found" });
    if (!isSuper(ctx.user) && row.orgId !== (ctx.user?.orgId ?? -1)) {
      throw new TRPCError({ code: "NOT_FOUND", message: "Export not found" });
    }
    if (row.status !== "ready") {
      throw new TRPCError({ code: "BAD_REQUEST", message: "This export cannot be downloaded: it is not ready, or it has expired" });
    }
    const token = newDownloadToken();
    const tokenExpiresAt = new Date(Date.now() + DOWNLOAD_TTL_MIN * 60_000);
    await db.update(dataExports).set({ downloadToken: token, tokenExpiresAt }).where(eq(dataExports.id, input.id));
    return { url: `/api/exports/${token}`, expiresAt: tokenExpiresAt, ttlMinutes: DOWNLOAD_TTL_MIN };
  }),

  // Scheduled, never immediate. An irreversible delete of a tenant's entire
  // history executed the moment somebody clicks has no way back from a
  // misclick or a misread ticket; the grace period is the feature.
  scheduleDeletion: superadmin
    .input(z.object({ orgId: z.number(), confirmName: z.string() }))
    .mutation(async ({ ctx, input }) => {
      const db = getDb();
      const rows = await db.select().from(orgs).where(eq(orgs.id, input.orgId)).limit(1);
      const org = rows[0];
      if (!org) throw new TRPCError({ code: "NOT_FOUND", message: "Organization not found" });
      // Typing the name is not ceremony: the id in a dropdown is one misclick
      // from the row above it, and this operation has nothing to inspect
      // afterwards.
      if (input.confirmName !== org.name) {
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: "Type the organization's exact name to confirm deletion",
        });
      }
      // Deleting your own org would delete your own account mid-request and
      // leave the purge half-done with nobody able to sign in and finish it.
      if ((ctx.user?.orgId ?? null) === input.orgId) {
        throw new TRPCError({ code: "BAD_REQUEST", message: "You cannot schedule deletion of your own organization" });
      }
      const scheduledFor = deletionDueAt();
      await db
        .update(orgs)
        .set({
          deletionRequestedAt: new Date(),
          deletionRequestedBy: ctx.user?.id ?? null,
          deletionScheduledFor: scheduledFor,
        })
        .where(eq(orgs.id, input.orgId));
      return { scheduledFor, graceDays: DELETION_GRACE_DAYS };
    }),

  cancelDeletion: superadmin.input(z.object({ orgId: z.number() })).mutation(async ({ input }) => {
    const db = getDb();
    await db
      .update(orgs)
      .set({ deletionRequestedAt: null, deletionRequestedBy: null, deletionScheduledFor: null })
      .where(eq(orgs.id, input.orgId));
    return { ok: true };
  }),

  // ─── Unclaimed devices ─────────────────────────────────────────────────────
  // MQTT auto-provisioning creates a gateway (and its meters) the first time
  // hardware speaks, before anyone has said which tenant it belongs to, so the
  // rows land with org_id NULL. Under org scoping a NULL-org device is
  // invisible to every tenant — the hardware keeps ingesting into a database
  // nobody can see, which looks exactly like a device that never connected.
  //
  // The full fix derives the tenant from a broker-authenticated client identity
  // and needs broker configuration. This is the part that does not: make the
  // limbo explicit and give a superadmin one action to end it.

  unclaimedDevices: superadmin.query(async () => {
    const db = getDb();
    const [gws, mtrs] = await Promise.all([
      // Directly polled devices are given away one by one: their row is shared.
      db.select().from(gateways).where(and(isNull(gateways.orgId), ne(gateways.transport, "tcp"))).orderBy(gateways.lastSeenAt),
      db
        .select({
          id: meters.id,
          name: meters.name,
          model: meters.model,
          deviceType: meters.deviceType,
          gatewayId: meters.gatewayId,
          status: meters.status,
          lastSeenAt: meters.lastSeenAt,
        })
        .from(meters)
        .where(isNull(meters.orgId))
        .orderBy(meters.lastSeenAt),
    ]);
    return {
      gateways: gws,
      devices: mtrs,
      total: gws.length + mtrs.length,
    };
  }),

  claimGateway: superadmin.input(z.object({ gatewayId: z.number(), orgId: z.number() })).mutation(async ({ input, ctx }) => {
    await assertOrgExists(input.orgId);
    const [gateway] = await getDb().select().from(gateways).where(eq(gateways.id, input.gatewayId)).limit(1);
    if (!gateway || gateway.transport === "tcp") throw new TRPCError({ code: "NOT_FOUND", message: "Gateway not found" });
    if (gateway.orgId !== null) throw gatewayTaken();
    Object.assign(ctx.audit, { note: `${gateway.name} (${gateway.uid})`, orgId: input.orgId });
    return { ok: true, devices: await giveGateway(gateway, input.orgId) };
  }),

  claimDevice: superadmin.input(z.object({ meterId: z.number(), orgId: z.number() })).mutation(async ({ input, ctx }) => {
    await assertOrgExists(input.orgId);
    const [meter] = await getDb().select().from(meters).where(eq(meters.id, input.meterId)).limit(1);
    if (!meter) throw new TRPCError({ code: "NOT_FOUND", message: "Device not found" });
    if (meter.orgId !== null) throw new TRPCError({ code: "CONFLICT", message: "This device already belongs to an organization" });
    if (meter.host !== null) await moveToOrg(meter, input.orgId);
    else {
      await getDb().update(meters).set({ orgId: input.orgId }).where(eq(meters.id, meter.id));
      await getDb().update(commands).set({ orgId: input.orgId }).where(eq(commands.meterId, meter.id));
    }
    fleetChanged();
    Object.assign(ctx.audit, { note: `${meter.name} (${modelName(meter.model)})`, orgId: input.orgId });
    return { ok: true };
  }),

  // ─── Pre-registered devices ────────────────────────────────────────────────
  // §1.4: the half of the null-org fix that needs no broker configuration.
  // Ingestion is a shared MQTT subscription, so the broker's authenticated
  // publisher identity never reaches us. Serial numbers, however, are known
  // before hardware ships — registering the UID in advance means the gateway
  // is stamped with the right tenant the moment it first publishes, and never
  // passes through the unclaimed queue at all.
  //
  // admin, not superadmin: registering a device for YOUR OWN org is ordinary
  // commissioning work. Only a superadmin may register one into another org,
  // which is what stampOrg already enforces.

  registrations: admin.query(async ({ ctx }) => {
    const db = getDb();
    const rows = await db
      .select({ reg: deviceRegistrations, orgName: orgs.name, siteName: sites.name })
      .from(deviceRegistrations)
      .leftJoin(orgs, eq(deviceRegistrations.orgId, orgs.id))
      .leftJoin(sites, eq(deviceRegistrations.siteId, sites.id))
      .where(orgWhere(ctx.user, deviceRegistrations.orgId))
      .orderBy(desc(deviceRegistrations.createdAt), desc(deviceRegistrations.id));
    return rows.map((r) => ({ ...r.reg, orgName: r.orgName, siteName: r.siteName }));
  }),

  registerDevice: admin
    .input(
      z.object({
        uid: z.string().trim().refine(isGatewayUid, INVALID_UID),
        orgId: z.number().optional(), // superadmin only; others get their own org
        siteId: z.number().nullable().optional(),
        note: z.string().max(255).optional(),
      }),
    )
    .mutation(async ({ ctx, input }) => {
      const db = getDb();
      const { uid } = input;
      // A non-superadmin cannot register into someone else's org: the explicit
      // value is ignored for them.
      const orgId = await orgForNew(ctx.user, { orgId: input.orgId });
      if (orgId === null) throw new TRPCError({ code: "BAD_REQUEST", message: "Choose an organization first" });
      await assertOrgExists(orgId);
      // The site must belong to the same tenant, or the device would arrive at
      // a site its own org cannot see.
      await assertSiteOf(ctx.user, input.siteId, orgId);
      // The gateway may already exist — registering after the fact is the
      // natural thing to try, so make it work rather than fail confusingly.
      const [arrived] = await db.select().from(gateways).where(eq(gateways.uid, uid)).limit(1);
      if (arrived && arrived.orgId !== null) throw gatewayTaken();
      let id: number;
      try {
        [{ id }] = await db
          .insert(deviceRegistrations)
          .values({
            uid,
            orgId,
            siteId: input.siteId ?? null,
            note: input.note?.trim() || null,
            createdBy: ctx.user?.id ?? null,
          })
          .$returningId();
      } catch (err) {
        if (isDuplicateKey(err)) throw new TRPCError({ code: "CONFLICT", message: `${uid} is already registered` });
        throw err;
      }
      // If the hardware beat the paperwork, apply it now instead of waiting
      // for a device that has already announced itself to announce itself again.
      if (arrived) {
        await giveGateway(arrived, orgId, input.siteId);
        await db.update(deviceRegistrations).set({ claimedAt: new Date(), gatewayId: arrived.id }).where(eq(deviceRegistrations.id, id));
      }
      return { id, claimedNow: arrived !== undefined };
    }),

  removeRegistration: admin.input(z.object({ id: z.number() })).mutation(async ({ ctx, input }) => {
    const db = getDb();
    const rows = await db
      .select({ orgId: deviceRegistrations.orgId })
      .from(deviceRegistrations)
      .where(eq(deviceRegistrations.id, input.id))
      .limit(1);
    if (!rows[0]) throw new TRPCError({ code: "NOT_FOUND", message: "Registration not found" });
    assertRowOrg(ctx.user, rows[0].orgId, "Registration");
    // Deleting a registration does NOT un-assign a gateway that already
    // arrived: the device is provisioned and owned at that point, and taking
    // its org away would make it vanish from the tenant that is using it.
    await db.delete(deviceRegistrations).where(eq(deviceRegistrations.id, input.id));
    return { ok: true };
  }),
});
