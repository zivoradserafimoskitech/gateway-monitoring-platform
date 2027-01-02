// What is old enough goes: the record of what happened and of who did it after
// RECORDS_KEEP_DAYS, and what only helps to find out why something did not work
// after a month. Measurements have a time of their own (telemetry/upkeep.ts).
//
// One replica at a time does this, every hour, in parts: a statement that
// deletes a million rows locks them all until it is done.
import { and, eq, exists, inArray, isNull, lt, or, sql, type SQL } from "drizzle-orm";
import { alias, type MySqlTable } from "drizzle-orm/mysql-core";
import { alarmNotifications, alarms, auditLog, commands, emsPlans, replicaHeartbeats, stateChanges, webhookDeliveries } from "@db/schema";
import { env } from "../lib/env";
import { guarded } from "../lib/error-reporting";
import { withLease } from "../lib/leader";
import { getDb } from "../queries/connection";

const DAY_MS = 86_400_000;
const EVERY_MS = 60 * 60_000;
/** After this long, the rest waits for the next run. */
const WORK_MS = 5 * 60_000;
const AT_ONCE = 5_000;
const WHILE_LOOKING_FOR_MISTAKES_DAYS = 30;

/** Deletes some of what is older than `before`. How many rows, 0 when nothing
 *  is left. */
type Part = (before: Date) => Promise<number>;

const rowsOf = (table: MySqlTable, which: (before: Date) => SQL | undefined): Part => async (before) => {
  const [res] = await getDb().delete(table).where(which(before)).limit(AT_ONCE);
  return res.affectedRows;
};

/** The messages about them as well. One that is still open stays. */
const oldAlarms: Part = async (before) => {
  const db = getDb();
  const ids = (await db.select({ id: alarms.id }).from(alarms).where(lt(alarms.resolvedAt, before)).limit(AT_ONCE)).map((a) => a.id);
  if (ids.length === 0) return 0;
  await db.delete(alarmNotifications).where(inArray(alarmNotifications.alarmId, ids));
  await db.delete(alarms).where(inArray(alarms.id, ids));
  return ids.length;
};

/** The last one of each setpoint stays, however old it is: a limit set once
 *  holds for years, and by this row the platform knows that it is its own
 *  (control/stop.ts). */
const oldCommands: Part = async (before) => {
  const db = getDb();
  const later = alias(commands, "later");
  const replaced = exists(
    db
      .select({ one: sql`1` })
      .from(later)
      .where(and(eq(later.meterId, commands.meterId), eq(later.controlKey, commands.controlKey), sql`${later.id} > ${commands.id}`)),
  );
  const ids = (
    await db
      .select({ id: commands.id })
      .from(commands)
      .where(and(lt(commands.createdAt, before), or(isNull(commands.meterId), isNull(commands.controlKey), replaced)))
      .limit(AT_ONCE)
  ).map((c) => c.id);
  if (ids.length > 0) await db.delete(commands).where(inArray(commands.id, ids));
  return ids.length;
};

const RECORDS: Record<string, Part> = {
  "changes of states": rowsOf(stateChanges, (before) => lt(stateChanges.at, before)),
  alarms: oldAlarms,
  commands: oldCommands,
  "entries of the audit log": rowsOf(auditLog, (before) => lt(auditLog.createdAt, before)),
};

const WORKINGS: Record<string, Part> = {
  // By when they were last tried, for which there is an index.
  "events sent to other systems": rowsOf(webhookDeliveries, (before) =>
    and(inArray(webhookDeliveries.status, ["delivered", "dead"]), lt(webhookDeliveries.nextAttemptAt, before)),
  ),
  // What came of them is among the commands.
  plans: rowsOf(emsPlans, (before) => and(lt(emsPlans.createdAt, before), lt(emsPlans.validTo, before))),
  "replicas that are gone": rowsOf(replicaHeartbeats, (before) => lt(replicaHeartbeats.updatedAt, before)),
};

/** One run. Returns how many rows were deleted, by what they are. */
export async function expire(now = Date.now(), recordsDays = env.recordsKeepDays): Promise<Record<string, number>> {
  const until = Date.now() + WORK_MS;
  const deleted: Record<string, number> = {};
  for (const [parts, days] of [
    [RECORDS, recordsDays],
    [WORKINGS, WHILE_LOOKING_FOR_MISTAKES_DAYS],
  ] as const) {
    for (const [what, some] of Object.entries(parts)) {
      for (let n = AT_ONCE; n > 0 && Date.now() < until; ) {
        n = await some(new Date(now - days * DAY_MS));
        if (n > 0) deleted[what] = (deleted[what] ?? 0) + n;
      }
    }
  }
  const told = Object.entries(deleted).map(([what, n]) => `${n} ${what}`);
  if (told.length > 0) console.log(`[records] old enough to be deleted: ${told.join(", ")}`);
  return deleted;
}

let timer: NodeJS.Timeout | null = null;

export function startExpireLoop(): void {
  if (timer) return;
  const run = guarded("old-records", () => withLease("old-records", () => expire(), { holdForMs: 2 * WORK_MS }));
  timer = setInterval(() => void run(), EVERY_MS);
  timer.unref();
  void run();
}
