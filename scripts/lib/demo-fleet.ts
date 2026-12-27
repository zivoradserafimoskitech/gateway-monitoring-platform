// Devices of the demo and of the end-to-end checks: polled directly, and in the
// first organisation there is, so that its people see them.
import { and, asc, inArray, isNotNull, like, type SQL } from "drizzle-orm";
import { forgetDevices } from "../../api/orgs/removal";
import { atDirectPlace } from "../../api/poller/direct-gateway";
import { getDb } from "../../api/queries/connection";
import { alarmRules, alarms, meters, orgs, type InsertMeter } from "../../db/schema";

export async function demoOrg(): Promise<number | null> {
  const [first] = await getDb().select({ id: orgs.id }).from(orgs).orderBy(asc(orgs.id)).limit(1);
  return first?.id ?? null;
}

export type DirectDevice = Pick<InsertMeter, "name" | "model" | "deviceType" | "brand" | "pollIntervalSec"> & { host: string; port: number; unitId: number };

export async function addDirectDevice(orgId: number | null, device: DirectDevice): Promise<number> {
  return atDirectPlace(orgId, async (place) => {
    const [{ id }] = await getDb()
      .insert(meters)
      .values({ ...device, ...place, orgId, phases: "three", status: "offline" })
      .$returningId();
    return id;
  });
}

/** Take away directly polled devices with everything stored about them, and the
 *  alarm rules named like this. */
export async function clearFleet(which: SQL, rulesLike: string): Promise<{ devices: number; rules: number }> {
  const db = getDb();
  const ids = (await db.select({ id: meters.id }).from(meters).where(and(isNotNull(meters.host), which))).map((m) => m.id);
  for (let i = 0; i < ids.length; i += 500) await forgetDevices(ids.slice(i, i + 500));
  const rules = (await db.select({ id: alarmRules.id }).from(alarmRules).where(like(alarmRules.name, rulesLike))).map((r) => r.id);
  if (rules.length > 0) {
    await db.delete(alarms).where(inArray(alarms.ruleId, rules));
    await db.delete(alarmRules).where(inArray(alarmRules.id, rules));
  }
  return { devices: ids.length, rules: rules.length };
}
