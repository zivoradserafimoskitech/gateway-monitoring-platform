// Events for other systems: queued, signed, sent, tried again.
//
// Queueing only writes a row. It happens while an alarm is raised or a setpoint
// written, and a slow receiver must not hold that up. Sending is done apart
// from it (api/lib/outbox.ts), each subscription by itself.
import { and, asc, eq, isNull, lte, min, notInArray, or, sql } from "drizzle-orm";
import {
  DELIVERY_HEADER,
  EVENT_HEADER,
  isWebhookEvent,
  SIGNATURE_HEADER,
  type WebhookEvent,
} from "@contracts/webhook-events";
import { webhookDeliveries, webhookSubscriptions } from "@db/schema";
import type { WebhookDelivery, WebhookSubscription } from "@db/schema";
import { request } from "../lib/egress";
import { guarded } from "../lib/error-reporting";
import { outbox } from "../lib/outbox";
import { getDb, type Db } from "../queries/connection";
import { parseJson } from "../queries/json";
import { thisSecond } from "../queries/time";
import { classify, isPermanent, nextAttemptAt } from "./retry";
import { signBody } from "./sign";

const SEND_TIMEOUT_MS = 10_000;
const TICK_MS = 5_000;
/** Longer than sending can take: after this it is taken for lost. */
const CLAIMED_MS = 60_000;

/** What a subscription asks for, without what is no event any more. */
export function subscribedEvents(sub: { events: unknown }): WebhookEvent[] {
  const events = parseJson<unknown>(sub.events);
  return Array.isArray(events) ? events.filter(isWebhookEvent) : [];
}

/**
 * Queue one event for every subscription that wants it: those of its own
 * organisation, and those of the platform. Takes the transaction in which the
 * thing happened, so that there is never one without the other. Returns how
 * many were queued.
 */
export async function enqueue(
  db: Pick<Db, "select" | "insert">,
  event: WebhookEvent,
  data: Record<string, unknown>,
  orgId: number | null,
): Promise<number> {
  const ofOrg = orgId === null ? isNull(webhookSubscriptions.orgId) : or(eq(webhookSubscriptions.orgId, orgId), isNull(webhookSubscriptions.orgId));
  const subs = await db.select().from(webhookSubscriptions).where(and(eq(webhookSubscriptions.enabled, true), ofOrg));
  // Matched here rather than with JSON_CONTAINS: there are few subscriptions,
  // and it is the same on every database.
  const wanted = subs.filter((s) => subscribedEvents(s).includes(event));
  if (wanted.length === 0) return 0;
  const at = new Date();
  await db.insert(webhookDeliveries).values(
    wanted.map((s) => ({
      subscriptionId: s.id,
      event,
      // The body is what it is now, and is sent like this however late: an
      // alarm that has ended meanwhile was still raised.
      payload: { event, at: at.toISOString(), data },
      status: "pending" as const,
      nextAttemptAt: thisSecond(at.getTime()),
      orgId: s.orgId,
    })),
  );
  webhooks.soon();
  return wanted.length;
}

/** The same, for something that must not fail because of it. */
export async function emit(event: WebhookEvent, data: Record<string, unknown>, orgId: number | null): Promise<number> {
  try {
    return await enqueue(getDb(), event, data, orgId);
  } catch (e) {
    console.warn("[webhook] enqueue failed:", e instanceof Error ? e.message : e);
    return 0;
  }
}

// ─── Sending ─────────────────────────────────────────────────────────────────
const pending = eq(webhookDeliveries.status, "pending");

async function receivers(busy: number[]): Promise<number[]> {
  const rows = await getDb()
    .select({ id: webhookDeliveries.subscriptionId })
    .from(webhookDeliveries)
    .where(and(pending, lte(webhookDeliveries.nextAttemptAt, new Date()), busy.length > 0 ? notInArray(webhookDeliveries.subscriptionId, busy) : undefined))
    .groupBy(webhookDeliveries.subscriptionId)
    .orderBy(asc(min(webhookDeliveries.nextAttemptAt)))
    .limit(100);
  return rows.map((r) => r.id);
}

async function claim(subscriptionId: number): Promise<WebhookDelivery[]> {
  const db = getDb();
  const [next] = await db
    .select()
    .from(webhookDeliveries)
    .where(and(eq(webhookDeliveries.subscriptionId, subscriptionId), pending, lte(webhookDeliveries.nextAttemptAt, new Date())))
    .orderBy(asc(webhookDeliveries.id))
    .limit(1);
  if (!next) return [];
  const attempts = next.attempts + 1;
  const [res] = await db
    .update(webhookDeliveries)
    .set({ attempts, nextAttemptAt: new Date(Date.now() + CLAIMED_MS) })
    .where(and(eq(webhookDeliveries.id, next.id), pending, eq(webhookDeliveries.attempts, next.attempts)));
  return res.affectedRows === 1 ? [{ ...next, attempts }] : [];
}

interface Attempt {
  status: number | null;
  error: string | null;
  retryAfterMs: number | null;
}

async function attempt(sub: WebhookSubscription, delivery: WebhookDelivery): Promise<Attempt> {
  const body = JSON.stringify({ id: delivery.id, ...parseJson<Record<string, unknown>>(delivery.payload) });
  try {
    const res = await request(sub.url, {
      timeoutMs: SEND_TIMEOUT_MS,
      headers: {
        "content-type": "application/json",
        [SIGNATURE_HEADER]: signBody(sub.secret, body, Math.floor(Date.now() / 1000)),
        // The same at every attempt, so that a receiver can tell a repeat: an
        // answer lost on its way back looks like a failure from here.
        [DELIVERY_HEADER]: String(delivery.id),
        [EVENT_HEADER]: delivery.event,
      },
      body,
    });
    return { status: res.status, error: null, retryAfterMs: res.retryAfterMs };
  } catch (e) {
    return { status: null, error: e instanceof Error ? e.message : String(e), retryAfterMs: null };
  }
}

async function sendOne(subscriptionId: number, [delivery]: WebhookDelivery[]): Promise<boolean> {
  const db = getDb();
  const waiting = and(eq(webhookDeliveries.subscriptionId, subscriptionId), pending);
  const [sub] = await db.select().from(webhookSubscriptions).where(eq(webhookSubscriptions.id, subscriptionId)).limit(1);
  // Switched off with some still waiting: "stop sending me things" is meant,
  // and not a burst of old ones when it is switched on again.
  if (!sub?.enabled) {
    await db.update(webhookDeliveries).set({ status: "dead", lastError: "The subscription has been switched off" }).where(waiting);
    return true;
  }
  const res = await attempt(sub, delivery);
  const outcome = classify(res.status, res.error, delivery.attempts);
  const now = new Date();
  if (outcome.kind === "delivered") {
    await db
      .update(webhookDeliveries)
      .set({ status: "delivered", responseStatus: outcome.status, deliveredAt: now, lastError: null })
      .where(eq(webhookDeliveries.id, delivery.id));
    await db.update(webhookSubscriptions).set({ consecutiveFailures: 0, lastSuccessAt: now, lastError: null }).where(eq(webhookSubscriptions.id, sub.id));
    return true;
  }
  const lastError = outcome.error.slice(0, 500);
  await db
    .update(webhookDeliveries)
    .set({
      responseStatus: outcome.status,
      lastError,
      ...(outcome.kind === "retry" ? { nextAttemptAt: nextAttemptAt(delivery.attempts, now) } : { status: "dead" as const }),
    })
    .where(eq(webhookDeliveries.id, delivery.id));
  if (res.retryAfterMs !== null) {
    // "Not before": holds for everything that waits for this receiver.
    const until = new Date(now.getTime() + Math.min(res.retryAfterMs, 3_600_000));
    await db.update(webhookDeliveries).set({ nextAttemptAt: until }).where(and(waiting, lte(webhookDeliveries.nextAttemptAt, until)));
  }
  // Counted, so that an address that no longer works can be seen. It is never
  // switched off for it: people would find out weeks later.
  await db
    .update(webhookSubscriptions)
    .set({ consecutiveFailures: sql`${webhookSubscriptions.consecutiveFailures} + 1`, lastErrorAt: now, lastError })
    .where(eq(webhookSubscriptions.id, sub.id));
  // One event refused says nothing about the next. No answer, or "not now", does.
  return outcome.status !== null && isPermanent(outcome.status);
}

export const webhooks = outbox<WebhookDelivery>("webhooks", { receivers, claim, send: sendOne });

let timer: NodeJS.Timeout | null = null;

export function startWebhookLoop(): void {
  if (timer) return;
  timer = setInterval(() => void guarded("webhooks", webhooks.run)(), TICK_MS);
  timer.unref();
}
