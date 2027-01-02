// An alarm together with where it is: device, gateway, site, organisation.
//
// The alarms table does not say whose an alarm is. That follows from the device,
// or from the gateway when it is about the gateway itself, and so moves with the
// hardware. An alarm of the platform has neither, and belongs to nobody.
import { and, count, desc, eq, inArray, isNull, or, sql, type SQL } from "drizzle-orm";
import { alias } from "drizzle-orm/mysql-core";
import { alarms, gateways, meters, orgs, sites, users } from "@db/schema";
import { getDb } from "../queries/connection";
import { isSuper, type Caller } from "../lib/org-scope";
import { hardwareOf, type Hardware } from "../sites/places";

export const alarmOrgId = sql<number | null>`coalesce(${meters.orgId}, ${gateways.orgId})`;
/** A device without a site of its own is at the site of its gateway. */
export const alarmSiteId = sql<number | null>`coalesce(${meters.siteId}, ${gateways.siteId})`;

const whoAcknowledged = alias(users, "who_acknowledged");
const whoResolved = alias(users, "who_resolved");

export const locatedAlarms = () =>
  getDb()
    .select({
      alarm: alarms,
      meterName: meters.name,
      gatewayName: gateways.name,
      siteId: alarmSiteId,
      siteName: sites.name,
      timezone: sites.timezone,
      orgId: alarmOrgId,
      orgName: orgs.name,
      acknowledgedByName: whoAcknowledged.name,
      resolvedByName: whoResolved.name,
    })
    .from(alarms)
    .leftJoin(meters, eq(meters.id, alarms.meterId))
    .leftJoin(gateways, eq(gateways.id, sql`coalesce(${meters.gatewayId}, ${alarms.gatewayId})`))
    .leftJoin(sites, eq(sites.id, alarmSiteId))
    .leftJoin(orgs, eq(orgs.id, alarmOrgId))
    .leftJoin(whoAcknowledged, eq(whoAcknowledged.id, alarms.acknowledgedBy))
    .leftJoin(whoResolved, eq(whoResolved.id, alarms.resolvedBy))
    .$dynamic();

export type LocatedAlarm = Awaited<ReturnType<typeof locatedAlarms>>[number];

/** The alarms about this hardware; null = about anything. A condition on the
 *  alarms alone: of those of three years the newest are found at once that way,
 *  and only they are joined with the rest. */
export const alarmsAbout = (hardware: Hardware | null): SQL | undefined =>
  hardware ? or(inArray(alarms.meterId, hardware.devices), and(isNull(alarms.meterId), inArray(alarms.gatewayId, hardware.gateways))) : undefined;

/** Those this person may see: of the organisation they act in. */
export const visibleAlarms = async (user: Caller | null): Promise<SQL | undefined> =>
  alarmsAbout(await hardwareOf({ orgId: isSuper(user) ? undefined : (user!.orgId ?? -1) }));

/** The newest of them, by one of their times. */
export async function newestAlarms(where: SQL | undefined, limit: number, by: "triggeredAt" | "acknowledgedAt" | "resolvedAt" = "triggeredAt"): Promise<LocatedAlarm[]> {
  const order = [desc(alarms[by]), desc(alarms.id)];
  const rows = await getDb().select({ id: alarms.id }).from(alarms).where(where).orderBy(...order).limit(limit);
  if (rows.length === 0) return [];
  return locatedAlarms()
    .where(inArray(alarms.id, rows.map((r) => r.id)))
    .orderBy(...order);
}

/** How many are open. */
export async function alarmCounts(user: Caller | null): Promise<{ active: number; acknowledged: number }> {
  const rows = await getDb()
    .select({ status: alarms.status, n: count() })
    .from(alarms)
    .where(and(inArray(alarms.status, ["active", "acknowledged"]), await visibleAlarms(user)))
    .groupBy(alarms.status);
  const of = (status: "active" | "acknowledged") => rows.find((r) => r.status === status)?.n ?? 0;
  return { active: of("active"), acknowledged: of("acknowledged") };
}

export async function locateAlarm(id: number): Promise<LocatedAlarm | undefined> {
  return (await locatedAlarms().where(eq(alarms.id, id)).limit(1))[0];
}

/** What a silence can be about. */
export const subjectOf = (a: LocatedAlarm) => ({ ruleId: a.alarm.ruleId, meterId: a.alarm.meterId, siteId: a.siteId, orgId: a.orgId });
