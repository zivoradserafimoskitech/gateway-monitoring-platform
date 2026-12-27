// What nobody else does in time: tell about alarms that were silenced when they
// were raised, or whose replica stopped before it could; tell the next ones when
// nobody has reacted; close what no rule looks after any more.
//
// Runs on every replica. Each step only does what is still to be done.
import { and, eq, exists, isNotNull, isNull, lte, notExists, or, sql } from "drizzle-orm";
import { alias } from "drizzle-orm/mysql-core";
import { alarmBreachState, alarmNotifications, alarmRules, alarms, meters, notificationChannels } from "@db/schema";
import { guarded } from "../lib/error-reporting";
import { getDb } from "../queries/connection";
import { announceOne, reachNow, unannounced, write } from "./announce";
import { alarmOrgId, locatedAlarms, subjectOf } from "./located";
import { silences } from "./quiet";
import { closeAlarms } from "./system";

const SWEEP_MS = 60_000;

/** How long an alarm may stay without anybody reacting. */
export const escalateAfterMs = (): number => Math.max(1, Number(process.env.ALARM_ESCALATE_MIN) || 15) * 60_000;

/** Those that nobody has been told about, as soon as nothing silences them. */
async function catchUp(now: number): Promise<void> {
  const waiting = await locatedAlarms().where(unannounced);
  if (waiting.length === 0) return;
  const [silenced, reach] = [await silences(now), await reachNow(new Date(now))];
  for (const a of waiting) await announceOne(a, await silenced(subjectOf(a)), reach);
}

/** Those that nobody has acknowledged, to the channels that are for this. */
async function escalate(now: number): Promise<void> {
  const db = getDb();
  const untold = db
    .select({ one: sql`1` })
    .from(notificationChannels)
    .where(
      and(
        eq(notificationChannels.enabled, 1),
        eq(notificationChannels.escalation, 1),
        or(isNull(notificationChannels.orgId), sql`${notificationChannels.orgId} = ${alarmOrgId}`),
        notExists(
          db
            .select({ one: sql`1` })
            .from(alarmNotifications)
            .where(
              and(
                eq(alarmNotifications.alarmId, alarms.id),
                eq(alarmNotifications.channelId, notificationChannels.id),
                eq(alarmNotifications.kind, "escalation"),
              ),
            ),
        ),
      ),
    );
  const late = await locatedAlarms().where(and(eq(alarms.status, "active"), lte(alarms.announcedAt, new Date(now - escalateAfterMs())), exists(untold)));
  if (late.length === 0) return;
  const [silenced, reach] = [await silences(now), await reachNow(new Date(now))];
  for (const a of late) {
    // Whoever has been called may have silenced it while they work on it.
    if (await silenced(subjectOf(a))) continue;
    await write(db, a, "escalation", reach(a.orgId, true).map((c) => c.id));
  }
}

/** A rule that is gone, switched off, or no longer about this device will
 *  never find that its alarm is over. */
async function closeLeftovers(): Promise<void> {
  const db = getDb();
  const rule = alias(alarmRules, "r");
  const device = alias(meters, "m");
  const lookedAfter = (ruleId: typeof alarms.ruleId | typeof alarmBreachState.ruleId, meterId: typeof alarms.meterId | typeof alarmBreachState.meterId) =>
    exists(
      db
        .select({ one: sql`1` })
        .from(rule)
        .innerJoin(device, eq(device.id, meterId))
        .where(
          and(
            eq(rule.id, ruleId),
            eq(rule.enabled, true),
            or(isNull(rule.meterId), eq(rule.meterId, device.id)),
            or(isNull(rule.orgId), eq(rule.orgId, device.orgId)),
          ),
        ),
    );
  await closeAlarms(and(isNotNull(alarms.ruleId), sql`not ${lookedAfter(alarms.ruleId, alarms.meterId)}`));
  await db.delete(alarmBreachState).where(sql`not ${lookedAfter(alarmBreachState.ruleId, alarmBreachState.meterId)}`);
}

export async function alarmSweep(now = Date.now()): Promise<void> {
  await closeLeftovers();
  await catchUp(now);
  await escalate(now);
}

let timer: NodeJS.Timeout | null = null;

export function startAlarmSweep(): void {
  if (timer) return;
  timer = setInterval(() => void guarded("alarm-sweep", alarmSweep)(), SWEEP_MS);
  timer.unref();
}
