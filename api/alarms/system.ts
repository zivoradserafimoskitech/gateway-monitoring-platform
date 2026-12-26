// Alarms the platform raises itself: a device or gateway that went silent, a
// setpoint that cannot be delivered, a part of the platform that stopped.
//
// Every replica may notice the same condition. The unique active_dedup_key
// (rule:meter:gateway:metric) lets one of them open the alarm, and closing is
// counted, so people are told once about each.
import { and, eq, inArray, type SQL } from "drizzle-orm";
import { alarms } from "@db/schema";
import type { InsertAlarm } from "@db/schema";
import { getDb } from "../queries/connection";
import { isDuplicateKey } from "../queries/errors";
import { notifyAlarmBreach, notifyAlarmResolved } from "./notify";

export type SystemAlarm = Pick<InsertAlarm, "metric" | "message"> &
  Partial<Pick<InsertAlarm, "meterId" | "gatewayId" | "severity" | "value" | "threshold">>;

/** Open an alarm and tell people, unless it is open already. */
export async function openAlarm(alarm: SystemAlarm): Promise<boolean> {
  try {
    const [row] = await getDb()
      .insert(alarms)
      .values({ ...alarm, message: alarm.message.slice(0, 500), status: "active", triggeredAt: new Date() })
      .$returningId();
    void notifyAlarmBreach(row.id);
    return true;
  } catch (err) {
    if (isDuplicateKey(err)) return false;
    throw err;
  }
}

/** Close open alarms that match and tell people. An acknowledged one too: the
 *  condition is over either way. */
export async function closeAlarms(metric: string, where?: SQL): Promise<number> {
  const db = getDb();
  const open = inArray(alarms.status, ["active", "acknowledged"]);
  const rows = await db.select({ id: alarms.id }).from(alarms).where(and(eq(alarms.metric, metric), open, where));
  let closed = 0;
  for (const { id } of rows) {
    const [res] = await db
      .update(alarms)
      .set({ status: "resolved", resolvedAt: new Date() })
      .where(and(eq(alarms.id, id), open));
    if (res.affectedRows !== 1) continue; // another replica was first
    closed++;
    void notifyAlarmResolved(id);
  }
  return closed;
}
