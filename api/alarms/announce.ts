// Telling people about an alarm: that it has been raised, that nobody has
// reacted, that it is over.
//
// What is to be told is written down in the same transaction as the change it
// is about: messages to people (deliver.ts) and events for other systems
// (webhooks/dispatch.ts). Both queues are worked off apart from here, so that a
// slow receiver holds up nothing and a crash loses nothing.
import { and, eq, isNull } from "drizzle-orm";
import { whoIsTold } from "@contracts/oncall";
import type { WebhookEvent } from "@contracts/webhook-events";
import { alarmNotifications, alarms, notificationChannels, onCallShifts } from "@db/schema";
import type { AlarmNotification, NotificationChannel } from "@db/schema";
import { captureError } from "../lib/error-reporting";
import { getDb, type Db, type Tx } from "../queries/connection";
import { thisSecond } from "../queries/time";
import { enqueue } from "../webhooks/dispatch";
import { messages } from "./deliver";
import { locateAlarm, subjectOf, type LocatedAlarm } from "./located";
import { silences, type Silence } from "./quiet";

/** The body of an alarm event. One shape for all of them, so that a receiver
 *  reads them the same way and follows one condition by its alarm id. */
const alarmEvent = ({ alarm: a, ...at }: LocatedAlarm): Record<string, unknown> => ({
  alarmId: a.id,
  ruleId: a.ruleId,
  meterId: a.meterId,
  meterName: at.meterName,
  gatewayId: a.gatewayId,
  gatewayName: at.gatewayName,
  siteId: at.siteId,
  siteName: at.siteName,
  metric: a.metric,
  value: a.value,
  threshold: a.threshold,
  severity: a.severity,
  message: a.message,
  status: a.status,
  triggeredAt: a.triggeredAt.toISOString(),
  acknowledgedAt: a.acknowledgedAt?.toISOString() ?? null,
  resolvedAt: a.resolvedAt?.toISOString() ?? null,
});

const publish = (tx: Tx, event: WebhookEvent, a: LocatedAlarm, more: Record<string, unknown> = {}): Promise<number> =>
  enqueue(tx, event, { ...alarmEvent(a), ...more }, a.orgId);

/** Who is to be told just now about an alarm of this organisation. */
export type Reach = (orgId: number | null, escalation: boolean) => NotificationChannel[];

export async function reachNow(now = new Date()): Promise<Reach> {
  const db = getDb();
  const [channels, shifts] = await Promise.all([
    db.select().from(notificationChannels).where(eq(notificationChannels.enabled, 1)),
    db.select().from(onCallShifts).where(eq(onCallShifts.enabled, true)),
  ]);
  return (orgId, escalation) => {
    const candidates = channels.filter((c) => (c.orgId === null || c.orgId === orgId) && (c.escalation === 1) === escalation);
    const told = whoIsTold(candidates, shifts, now);
    for (const owner of told.gaps) console.warn(`[alarms] nobody is on duty for ${owner === null ? "the platform" : `organization ${owner}`}: all of its channels are told`);
    return told.channels;
  };
}

/** Messages for these channels, except for those a channel has already. They go
 *  out in a moment, by when the transaction is through. */
export async function write(db: Pick<Db, "insert">, a: LocatedAlarm, kind: AlarmNotification["kind"], channelIds: number[]): Promise<number> {
  if (channelIds.length === 0) return 0;
  const [res] = await db
    .insert(alarmNotifications)
    .ignore()
    .values(channelIds.map((channelId) => ({ alarmId: a.alarm.id, channelId, kind, status: "pending" as const, nextAttemptAt: thisSecond(), orgId: a.orgId })));
  if (res.affectedRows > 0) messages.soon();
  return res.affectedRows;
}

/** Nobody has been told about it. */
export const unannounced = and(eq(alarms.status, "active"), isNull(alarms.announcedAt));

/** Tell people about one alarm, or write down why not. */
export async function announceOne(a: LocatedAlarm, silence: Silence | null, reach: Reach): Promise<void> {
  const { id, suppressedReason: before } = a.alarm;
  const still = and(eq(alarms.id, id), unannounced);
  if (silence) {
    if (before === silence.reason) return;
    await getDb().transaction(async (tx) => {
      const [res] = await tx
        .update(alarms)
        .set({ suppressedReason: silence.reason })
        .where(and(still, before === null ? isNull(alarms.suppressedReason) : undefined));
      // An event all the same: a system that mirrors the alarms must not take
      // it that nothing has happened. One, whatever silences it later.
      if (res.affectedRows === 1 && before === null) {
        await publish(tx, "alarm.suppressed", a, { suppressedReason: silence.reason, suppressionScope: silence.by });
      }
    });
    return;
  }
  await getDb().transaction(async (tx) => {
    const [res] = await tx.update(alarms).set({ announcedAt: new Date(), suppressedReason: null }).where(still);
    if (res.affectedRows !== 1) return; // told by another replica, or over
    await write(tx, a, "initial", reach(a.orgId, false).map((c) => c.id));
    await publish(tx, "alarm.raised", a);
  });
}

/** Tell people about an alarm that has just been raised. Should it fail, the
 *  sweep (sweep.ts) does so within a minute. */
export async function announce(id: number): Promise<void> {
  try {
    const a = await locateAlarm(id);
    if (a) await announceOne(a, await (await silences())(subjectOf(a)), await reachNow());
  } catch (err) {
    captureError(err, { task: "announce-alarm", alarmId: id });
  }
}

/** Somebody has seen to it. */
export const announceAcknowledged = (tx: Tx, a: LocatedAlarm): Promise<number> => publish(tx, "alarm.acknowledged", a);

/** That it is over goes to whoever has been told that it was there, on duty or
 *  not. One whose message is still on its way hears of both in one. */
export async function announceOver(tx: Tx, a: LocatedAlarm): Promise<void> {
  const told = await tx
    .selectDistinct({ id: notificationChannels.id })
    .from(alarmNotifications)
    .innerJoin(notificationChannels, eq(notificationChannels.id, alarmNotifications.channelId))
    .where(and(eq(alarmNotifications.alarmId, a.alarm.id), eq(alarmNotifications.status, "sent"), eq(notificationChannels.enabled, 1)));
  await write(tx, a, "resolved", told.map((c) => c.id));
  await publish(tx, "alarm.resolved", a, { resolvedBy: a.alarm.resolvedBy === null ? "condition" : "person" });
}
