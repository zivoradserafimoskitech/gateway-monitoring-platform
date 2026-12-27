// §9.15: outbound webhook subscription management (admin only).
//
// Admin rather than operator, matching api-keys: a subscription is a standing
// export of this tenant's alarm and control history to a third party, which is
// closer to handing out a credential than to configuring a device.
//
// The signing secret is returned EXACTLY once — at creation and on rotation.
// It is stored in plaintext because it must be reproduced to sign each
// delivery, not compared, but there is no reason for a list query to keep
// handing it back afterwards.
import { z } from "zod";
import { TRPCError } from "@trpc/server";
import { and, desc, eq, inArray } from "drizzle-orm";
import { createRouter, admin, type AuditNote } from "../middleware";
import { getDb } from "../queries/connection";
import { thisSecond } from "../queries/time";
import { orgs, webhookDeliveries, webhookSubscriptions } from "@db/schema";
import { subscribedEvents, webhooks } from "../webhooks/dispatch";
import { newSecret } from "../webhooks/sign";
import { WEBHOOK_EVENTS, type WebhookEvent } from "@contracts/webhook-events";
import { parseEgressUrl, BlockedEgressError } from "../lib/egress";
import { assertOrgWrite, orgWhere, ownerOrShared, type Caller } from "../lib/org-scope";

function validateUrl(url: string): void {
  try {
    parseEgressUrl(url);
  } catch (e) {
    const msg = e instanceof BlockedEgressError ? e.message : "Give the full address, starting with https://";
    throw new TRPCError({ code: "BAD_REQUEST", message: msg });
  }
}

// Everything except the secret. Listing a signing key on every page load would
// undo the point of showing it once.
const publicColumns = {
  id: webhookSubscriptions.id,
  name: webhookSubscriptions.name,
  url: webhookSubscriptions.url,
  events: webhookSubscriptions.events,
  enabled: webhookSubscriptions.enabled,
  consecutiveFailures: webhookSubscriptions.consecutiveFailures,
  lastSuccessAt: webhookSubscriptions.lastSuccessAt,
  lastErrorAt: webhookSubscriptions.lastErrorAt,
  lastError: webhookSubscriptions.lastError,
  orgId: webhookSubscriptions.orgId,
  orgName: orgs.name,
  createdAt: webhookSubscriptions.createdAt,
};

async function subscriptionToChange({ user, audit }: { user: Caller | null; audit: AuditNote }, id: number): Promise<void> {
  const [row] = await getDb()
    .select({ name: webhookSubscriptions.name, orgId: webhookSubscriptions.orgId })
    .from(webhookSubscriptions)
    .where(eq(webhookSubscriptions.id, id))
    .limit(1);
  assertOrgWrite(user, row?.orgId, "Subscription");
  Object.assign(audit, { note: row.name, orgId: row.orgId });
}

// The event catalogue is not served as a procedure: it lives in contracts/,
// which is compiled into both sides, so the list the screen offers and the list
// the API validates against are the same array rather than two that have to be
// kept in step.
export const webhooksRouter = createRouter({
  list: admin.query(async ({ ctx }) => {
    const rows = await getDb()
      .select(publicColumns)
      .from(webhookSubscriptions)
      .leftJoin(orgs, eq(orgs.id, webhookSubscriptions.orgId))
      .where(orgWhere(ctx.user, webhookSubscriptions.orgId))
      .orderBy(desc(webhookSubscriptions.createdAt), desc(webhookSubscriptions.id));
    return rows.map((r) => ({ ...r, events: subscribedEvents(r) }));
  }),

  create: admin
    .input(
      z.object({
        name: z.string().trim().min(1).max(255),
        url: z.string().trim().min(1).max(1000),
        // At least one: a subscription to nothing is a webhook that can never
        // fire, and an integrator debugging why would have nowhere to look.
        events: z.array(z.enum(WEBHOOK_EVENTS)).min(1),
        /** For a platform administrator: null = what happens anywhere. */
        orgId: z.number().nullable().optional(),
      }),
    )
    .mutation(async ({ ctx, input }) => {
      validateUrl(input.url);
      const orgId = await ownerOrShared(ctx.user, input.orgId);
      ctx.audit.orgId = orgId;
      const secret = newSecret();
      const inserted = await getDb()
        .insert(webhookSubscriptions)
        .values({
          name: input.name,
          url: input.url,
          secret,
          events: [...new Set(input.events)],
          orgId,
        })
        .$returningId();
      return { id: inserted[0].id, secret };
    }),

  update: admin
    .input(
      z.object({
        id: z.number(),
        name: z.string().trim().min(1).max(255).optional(),
        url: z.string().trim().min(1).max(1000).optional(),
        events: z.array(z.enum(WEBHOOK_EVENTS)).min(1).optional(),
        enabled: z.boolean().optional(),
      }),
    )
    .mutation(async ({ ctx, input: { id, events, ...input } }) => {
      await subscriptionToChange(ctx, id);
      if (input.url !== undefined) validateUrl(input.url);
      const set = { ...input, ...(events ? { events: [...new Set(events)] } : {}) };
      if (Object.values(set).some((v) => v !== undefined)) await getDb().update(webhookSubscriptions).set(set).where(eq(webhookSubscriptions.id, id));
      return { ok: true };
    }),

  // Rotation exists because the alternative, when a secret leaks, is deleting
  // the subscription and rebuilding it — which loses its delivery history at
  // exactly the moment somebody needs to read it.
  rotateSecret: admin.input(z.object({ id: z.number() })).mutation(async ({ ctx, input }) => {
    await subscriptionToChange(ctx, input.id);
    const secret = newSecret();
    await getDb().update(webhookSubscriptions).set({ secret }).where(eq(webhookSubscriptions.id, input.id));
    return { secret };
  }),

  remove: admin.input(z.object({ id: z.number() })).mutation(async ({ ctx, input }) => {
    await subscriptionToChange(ctx, input.id);
    const db = getDb();
    await db.delete(webhookDeliveries).where(eq(webhookDeliveries.subscriptionId, input.id));
    await db.delete(webhookSubscriptions).where(eq(webhookSubscriptions.id, input.id));
    return { ok: true };
  }),

  deliveries: admin
    .input(
      z.object({
        subscriptionId: z.number().optional(),
        status: z.enum(["pending", "delivered", "dead"]).optional(),
        limit: z.number().int().min(1).max(200).default(50),
      }),
    )
    .query(async ({ ctx, input }) => {
      const conds = [
        orgWhere(ctx.user, webhookDeliveries.orgId),
        input.subscriptionId ? eq(webhookDeliveries.subscriptionId, input.subscriptionId) : undefined,
        input.status ? eq(webhookDeliveries.status, input.status) : undefined,
      ];
      const rows = await getDb()
        .select({
          id: webhookDeliveries.id,
          subscriptionId: webhookDeliveries.subscriptionId,
          subscriptionName: webhookSubscriptions.name,
          event: webhookDeliveries.event,
          status: webhookDeliveries.status,
          attempts: webhookDeliveries.attempts,
          nextAttemptAt: webhookDeliveries.nextAttemptAt,
          responseStatus: webhookDeliveries.responseStatus,
          lastError: webhookDeliveries.lastError,
          deliveredAt: webhookDeliveries.deliveredAt,
          createdAt: webhookDeliveries.createdAt,
        })
        .from(webhookDeliveries)
        .leftJoin(webhookSubscriptions, eq(webhookSubscriptions.id, webhookDeliveries.subscriptionId))
        .where(and(...conds))
        .orderBy(desc(webhookDeliveries.createdAt), desc(webhookDeliveries.id))
        .limit(input.limit);
      return rows.map((r) => ({ ...r, event: r.event as WebhookEvent }));
    }),

  // Re-queue a dead delivery. The receiver was fixed; the event they missed is
  // still the one they need, and re-deriving it from the database would give
  // them the world as it looks now rather than as it was.
  redeliver: admin.input(z.object({ ids: z.array(z.number()).min(1).max(100) })).mutation(async ({ ctx, input }) => {
    const db = getDb();
    const rows = await db
      .select({ id: webhookDeliveries.id, orgId: webhookDeliveries.orgId })
      .from(webhookDeliveries)
      .where(inArray(webhookDeliveries.id, input.ids));
    for (const r of rows) assertOrgWrite(ctx.user, r.orgId, "Delivery");
    if (rows.length === 0) return { requeued: 0 };
    await db
      .update(webhookDeliveries)
      .set({ status: "pending", attempts: 0, nextAttemptAt: thisSecond(), lastError: null })
      .where(inArray(webhookDeliveries.id, rows.map((r) => r.id)));
    webhooks.soon();
    return { requeued: rows.length };
  }),
});
