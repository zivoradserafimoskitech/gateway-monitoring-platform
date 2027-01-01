import { z } from "zod";
import { eq, desc } from "drizzle-orm";
import { TRPCError } from "@trpc/server";
import { authed, createRouter, engineer } from "../middleware";
import { getDb } from "../queries/connection";
import { commissioningSignoffs, sites } from "@db/schema";
import { checklistSummary } from "@contracts/commissioning";
import { isTimeZone } from "@contracts/tz";
import { siteChecklist, FRESHNESS_MS } from "../commissioning/evaluate";
import { assertOrgRead, assertOrgWrite, orgForNew, orgWhere, siteOrg } from "../lib/org-scope";
import { removeSite } from "../orgs/removal";
import { atSite, placesOf, type Place } from "../sites/places";

const TIMEZONE = z.string().trim().max(64).refine(isTimeZone, "Unknown time zone");

export const sitesRouter = createRouter({
  list: authed.query(async ({ ctx }) => {
    const db = getDb();
    // v8/D2: non-superadmin sees only their org's sites.
    return db.select().from(sites).where(orgWhere(ctx.user, sites.orgId)).orderBy(desc(sites.createdAt), desc(sites.id));
  }),

  create: engineer
    .input(
      z.object({
        name: z.string().min(1).max(255),
        address: z.string().max(500).optional(),
        timezone: TIMEZONE.default("UTC"),
        orgId: z.number().optional(), // v8/D2: superadmin only; others get their own org stamped
      }),
    )
    .mutation(async ({ input, ctx }) => {
      const db = getDb();
      const inserted = await db
        .insert(sites)
        .values({ name: input.name, address: input.address ?? null, timezone: input.timezone, orgId: await orgForNew(ctx.user, { orgId: input.orgId }) })
        .$returningId();
      const rows = await db.select().from(sites).where(eq(sites.id, inserted[0].id)).limit(1);
      return rows[0];
    }),

  update: engineer
    .input(
      z.object({
        id: z.number(),
        name: z.string().min(1).max(255).optional(),
        address: z.string().max(500).nullable().optional(),
        timezone: TIMEZONE.optional(),
        gridMeterId: z.number().nullable().optional(),
      }),
    )
    .mutation(async ({ input, ctx }) => {
      const { id, ...patch } = input;
      assertOrgWrite(ctx.user, await siteOrg(id), "Site");
      if (patch.gridMeterId != null) {
        const there = (await placesOf(atSite(id))).flatMap((p) => p.devices);
        if (!there.some((d) => d.id === patch.gridMeterId && d.deviceType === "meter" && d.partOfId === null)) {
          throw new TRPCError({ code: "BAD_REQUEST", message: "The meter at the grid connection has to be a meter of this site" });
        }
      }
      await getDb().update(sites).set(patch).where(eq(sites.id, id));
      return { ok: true };
    }),

  /** What stands there, and which of its devices count: see sites/places.ts. */
  devices: authed.input(z.object({ id: z.number() })).query(async ({ input, ctx }) => {
    const [site] = await getDb().select().from(sites).where(eq(sites.id, input.id)).limit(1);
    assertOrgRead(ctx.user, site?.orgId, "Site");
    const [place] = await placesOf(atSite(site.id));
    const nothing: Omit<Place, "site" | "name"> = { grid: null, inverters: [], batteries: [], devices: [] };
    return { ...nothing, ...place, name: site.name };
  }),

  remove: engineer.input(z.object({ id: z.number() })).mutation(async ({ input, ctx }) => {
    const [site] = await getDb().select().from(sites).where(eq(sites.id, input.id)).limit(1);
    assertOrgWrite(ctx.user, site?.orgId, "Site");
    ctx.audit.note = site.name;
    return { ok: true, ...(await removeSite(site)) };
  }),

  // ─── §9.10: commissioning ──────────────────────────────────────────────────
  // docs/commissioning.md described the procedure and that was the whole of
  // it: a document. An installer on a roof could not see what the last visit
  // had already done, and nobody at the office could tell which sites were
  // half-finished.
  //
  // Every step that CAN be verified from the system's own data is re-verified
  // on every call and cannot be ticked by hand. A checklist that only records
  // opinions is a form; one that checks itself is a tool.
  commissioning: authed.input(z.object({ siteId: z.number() })).query(async ({ ctx, input }) => {
    assertOrgRead(ctx.user, await siteOrg(input.siteId), "Site");
    const result = await siteChecklist(input.siteId);
    if (!result) throw new TRPCError({ code: "NOT_FOUND", message: "Site not found" });
    const signoff = await getDb()
      .select()
      .from(commissioningSignoffs)
      .where(eq(commissioningSignoffs.siteId, input.siteId))
      .limit(1);
    return {
      siteId: input.siteId,
      siteName: result.facts.siteName,
      steps: result.steps,
      summary: checklistSummary(result.steps),
      freshnessMs: FRESHNESS_MS,
      signoff: signoff[0] ?? null,
    };
  }),

  // The one step no query can establish. It does NOT override the derived
  // steps: a site can be signed and still show failures, which is exactly what
  // should happen when a gateway drops after handover — the signature records
  // what somebody saw, not what is true now.
  signCommissioning: engineer
    .input(
      z.object({
        siteId: z.number(),
        signedByName: z.string().trim().min(1).max(255),
        note: z.string().max(1000).optional(),
      }),
    )
    .mutation(async ({ ctx, input }) => {
      const org = await siteOrg(input.siteId);
      assertOrgWrite(ctx.user, org, "Site");
      const result = await siteChecklist(input.siteId);
      if (!result) throw new TRPCError({ code: "NOT_FOUND", message: "Site not found" });
      const db = getDb();
      await db
        .insert(commissioningSignoffs)
        .values({
          siteId: input.siteId,
          signedByName: input.signedByName,
          recordedBy: ctx.user?.id ?? null,
          note: input.note ?? null,
          // Snapshot, because the derived steps keep re-evaluating: without it
          // a site that was complete at handover and has since lost a gateway
          // would read as though it had been signed off in that state.
          stepsSnapshot: result.steps,
          signedAt: new Date(),
          orgId: org ?? null,
        })
        .onDuplicateKeyUpdate({
          set: {
            signedByName: input.signedByName,
            recordedBy: ctx.user?.id ?? null,
            note: input.note ?? null,
            stepsSnapshot: result.steps,
            signedAt: new Date(),
          },
        });
      return { ok: true };
    }),

  unsignCommissioning: engineer.input(z.object({ siteId: z.number() })).mutation(async ({ ctx, input }) => {
    assertOrgWrite(ctx.user, await siteOrg(input.siteId), "Site");
    await getDb().delete(commissioningSignoffs).where(eq(commissioningSignoffs.siteId, input.siteId));
    return { ok: true };
  }),
});
