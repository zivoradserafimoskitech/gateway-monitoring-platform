// The queue of messages about alarms, one row for each alarm and channel.
//
// A channel that does not take a message is tried again for as long as it is
// still worth knowing. What has piled up for a person meanwhile, or what comes
// in at once when a whole site has a problem, goes out as one message.
import { and, asc, eq, inArray, lte, min, notInArray } from "drizzle-orm";
import { alarmNotifications, alarms, notificationChannels } from "@db/schema";
import type { AlarmNotification, NotificationChannel } from "@db/schema";
import { guarded } from "../lib/error-reporting";
import { outbox } from "../lib/outbox";
import { getDb } from "../queries/connection";
import { thisSecond } from "../queries/time";
import { nextAttemptAt } from "../webhooks/retry";
import { send, type Outcome } from "./channels";
import { locatedAlarms, subjectOf } from "./located";
import { silences } from "./quiet";
import { compose, type Told } from "./wording";

/** Longer than sending can take: after this it is taken for lost. */
const CLAIMED_MS = 2 * 60_000;
/** Later than this nobody is helped by hearing that something was wrong. */
const GIVE_UP_AFTER_MS = 2 * 60 * 60_000;
/** Between two attempts at most: an alarm cannot wait for an hour. */
const LONGEST_WAIT_MS = 10 * 60_000;
const SILENCED_MS = 60_000;
const TICK_MS = 10_000;

/** How many alarms one message may be about, and how long it may be. */
const TOGETHER: Record<NotificationChannel["type"], { alarms: number; maxLength: number }> = {
  webhook: { alarms: 1, maxLength: 0 },
  telegram: { alarms: 100, maxLength: 4_000 },
  email: { alarms: 100, maxLength: 20_000 },
};

const pending = eq(alarmNotifications.status, "pending");
type Row = AlarmNotification;

async function receivers(busy: number[]): Promise<number[]> {
  const rows = await getDb()
    .select({ id: alarmNotifications.channelId })
    .from(alarmNotifications)
    .where(and(pending, lte(alarmNotifications.nextAttemptAt, new Date()), busy.length > 0 ? notInArray(alarmNotifications.channelId, busy) : undefined))
    .groupBy(alarmNotifications.channelId)
    .orderBy(asc(min(alarmNotifications.nextAttemptAt)))
    .limit(100);
  return rows.map((r) => r.id);
}

async function claim(channelId: number): Promise<Row[]> {
  const db = getDb();
  const [channel] = await db.select({ type: notificationChannels.type }).from(notificationChannels).where(eq(notificationChannels.id, channelId)).limit(1);
  const due = await db
    .select()
    .from(alarmNotifications)
    .where(and(eq(alarmNotifications.channelId, channelId), pending, lte(alarmNotifications.nextAttemptAt, new Date())))
    .orderBy(asc(alarmNotifications.id))
    .limit(channel ? TOGETHER[channel.type].alarms : 100);
  const ours: Row[] = [];
  for (const row of due) {
    const attempts = row.attempts + 1;
    const [res] = await db
      .update(alarmNotifications)
      .set({ attempts, nextAttemptAt: new Date(Date.now() + CLAIMED_MS) })
      .where(and(eq(alarmNotifications.id, row.id), pending, eq(alarmNotifications.attempts, row.attempts)));
    if (res.affectedRows === 1) ours.push({ ...row, attempts });
  }
  return ours;
}

const settle = async (rows: Row[], set: Partial<typeof alarmNotifications.$inferInsert>): Promise<void> => {
  if (rows.length > 0) await getDb().update(alarmNotifications).set(set).where(inArray(alarmNotifications.id, rows.map((r) => r.id)));
};

async function sendRows(channelId: number, rows: Row[]): Promise<boolean> {
  const db = getDb();
  const [channel] = await db.select().from(notificationChannels).where(eq(notificationChannels.id, channelId)).limit(1);
  if (!channel?.enabled) {
    await settle(rows, { status: "skipped", nextAttemptAt: null, error: "The channel is switched off" });
    return true;
  }
  const about = new Map((await locatedAlarms().where(inArray(alarms.id, rows.map((r) => r.alarmId)))).map((a) => [a.alarm.id, a]));
  const silenced = await silences();
  const going: Array<Row & Told> = [];
  for (const row of rows) {
    const a = about.get(row.alarmId);
    if (!a) {
      await settle([row], { status: "skipped", nextAttemptAt: null, error: "The alarm has been deleted" });
      continue;
    }
    if (row.kind === "escalation" && a.alarm.status !== "active") {
      const error = a.alarm.status === "acknowledged" ? "Acknowledged before it was sent" : "Over before it was sent";
      await settle([row], { status: "skipped", nextAttemptAt: null, error });
      continue;
    }
    const silence = a.alarm.status === "resolved" ? null : await silenced(subjectOf(a));
    if (silence) {
      // Silenced since it was written: it waits, and is not counted against it.
      await settle([row], { attempts: row.attempts - 1, nextAttemptAt: new Date(Date.now() + SILENCED_MS), error: silence.reason });
      continue;
    }
    going.push({ ...row, about: a });
  }
  if (going.length === 0) return true;

  const { maxLength } = TOGETHER[channel.type];
  const outcome = await send(channel, compose(going, { lang: channel.language, withOrg: channel.orgId === null, maxLength }));
  if (!outcome.sent) return failed(channel, going, outcome);

  await settle(going, { status: "sent", sentAt: new Date(), nextAttemptAt: null, error: null });
  // What ended while it was being sent: whoever ended it did not see that this
  // channel had been told. A text that already said so needs nothing further; a
  // program gets the second message it waits for.
  const saidSo = (r: Told): boolean => r.kind === "resolved" || (channel.type !== "webhook" && r.about.alarm.status === "resolved");
  const open = going.filter((r) => !saidSo(r)).map((r) => r.alarmId);
  if (open.length > 0) {
    // Reads with a lock: it waits for whoever is just about to end one.
    const over = await db.transaction((tx) =>
      tx.select({ id: alarms.id }).from(alarms).where(and(inArray(alarms.id, open), eq(alarms.status, "resolved"))).for("update"),
    );
    for (const { id } of over) {
      await db
        .insert(alarmNotifications)
        .ignore()
        .values({ alarmId: id, channelId, kind: "resolved", status: "pending", nextAttemptAt: thisSecond(), orgId: about.get(id)!.orgId });
    }
  }
  return true;
}

/** Later once more, or not at all. false = leave the channel alone for now. */
async function failed(channel: NotificationChannel, rows: Row[], outcome: Extract<Outcome, { sent: false }>): Promise<boolean> {
  const db = getDb();
  const error = outcome.error.slice(0, 500);
  if (outcome.movedTo) await db.update(notificationChannels).set({ target: outcome.movedTo }).where(eq(notificationChannels.id, channel.id));
  const refused = outcome.permanent && !outcome.movedTo;
  const now = Date.now();
  const old = (r: Row): boolean => now - r.createdAt.getTime() > GIVE_UP_AFTER_MS;
  const given = rows.filter((r) => refused || old(r));
  await settle(given, { status: "failed", nextAttemptAt: null, error });
  if (given.length > 0) console.warn(`[alarms] ${given.length} message(s) could not be delivered to channel ${channel.id} (${channel.name}): ${error}`);
  for (const r of rows.filter((x) => !given.includes(x))) {
    const wait = Math.min(nextAttemptAt(r.attempts, new Date(now)).getTime() - now, LONGEST_WAIT_MS);
    await settle([r], { error, nextAttemptAt: new Date(now + wait) });
  }
  if (outcome.retryAfterMs) {
    // "Not before": holds for everything that waits for this channel.
    const until = new Date(now + Math.min(outcome.retryAfterMs, GIVE_UP_AFTER_MS));
    await db.update(alarmNotifications).set({ nextAttemptAt: until }).where(and(eq(alarmNotifications.channelId, channel.id), pending, lte(alarmNotifications.nextAttemptAt, until)));
  }
  return false;
}

export const messages = outbox<Row>("alarm-messages", { receivers, claim, send: sendRows });

let timer: NodeJS.Timeout | null = null;

export function startMessageLoop(): void {
  if (timer) return;
  timer = setInterval(() => void guarded("alarm-messages", messages.run)(), TICK_MS);
  timer.unref();
}
