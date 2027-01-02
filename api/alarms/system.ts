// Alarms the platform raises itself: a device or gateway that went silent, a
// setpoint that cannot be delivered, a part of the platform that stopped. And
// the end of every alarm, whoever raised it.
//
// Every replica may notice the same condition. The unique active_dedup_key
// (rule:meter:gateway:metric) lets one of them open the alarm, and closing is
// a conditional update that only one can win, so people are told once.
import { and, eq, ne, type SQL } from "drizzle-orm";
import { alarms } from "@db/schema";
import type { InsertAlarm } from "@db/schema";
import { getDb } from "../queries/connection";
import { isDuplicateKey } from "../queries/errors";
import { announce, announceOver } from "./announce";
import { locatedAlarms } from "./located";

export type SystemAlarm = Pick<InsertAlarm, "metric" | "message"> &
  Partial<Pick<InsertAlarm, "meterId" | "gatewayId" | "severity" | "value" | "threshold">>;

/** Open an alarm and tell people, unless it is open already. */
export async function openAlarm(alarm: SystemAlarm): Promise<boolean> {
  let id: number;
  try {
    [{ id }] = await getDb()
      .insert(alarms)
      .values({ ...alarm, message: alarm.message.slice(0, 500), status: "active", triggeredAt: new Date() })
      .$returningId();
  } catch (err) {
    if (isDuplicateKey(err)) return false;
    throw err;
  }
  await announce(id);
  return true;
}

export const isOpen = ne(alarms.status, "resolved");

/** Close the open alarms that match and tell people. An acknowledged one too:
 *  the condition is over either way. `by`: the person who has closed it; null =
 *  it ended by itself. `at`: when, epoch ms. */
export async function closeAlarms(which: SQL | undefined, { by = null, at = Date.now() }: { by?: number | null; at?: number } = {}): Promise<number> {
  const db = getDb();
  let closed = 0;
  for (const a of await locatedAlarms().where(and(isOpen, which))) {
    // Never before it began: two values may have come in the wrong order.
    const end = { status: "resolved" as const, resolvedAt: new Date(Math.max(at, a.alarm.triggeredAt.getTime())), resolvedBy: by };
    const done = await db.transaction(async (tx) => {
      const [res] = await tx.update(alarms).set(end).where(and(eq(alarms.id, a.alarm.id), isOpen));
      if (res.affectedRows !== 1) return false; // another replica was first
      await announceOver(tx, { ...a, alarm: { ...a.alarm, ...end } });
      return true;
    });
    if (done) closed++;
  }
  return closed;
}
