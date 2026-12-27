// An alarm together with where it is: device, gateway, site, organisation.
//
// The alarms table does not say whose an alarm is. That follows from the device,
// or from the gateway when it is about the gateway itself, and so moves with the
// hardware. An alarm of the platform has neither, and belongs to nobody.
import { eq, sql, type SQL } from "drizzle-orm";
import { alias } from "drizzle-orm/mysql-core";
import { alarms, gateways, meters, orgs, sites, users } from "@db/schema";
import type { Alarm } from "@db/schema";
import { getDb } from "../queries/connection";
import { isSuper, type Caller } from "../lib/org-scope";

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

/** How many there are of each. */
export async function alarmCounts(user: Caller | null): Promise<Record<Alarm["status"], number>> {
  const rows = await getDb()
    .select({ status: alarms.status, n: sql<number>`count(*)` })
    .from(alarms)
    .leftJoin(meters, eq(meters.id, alarms.meterId))
    .leftJoin(gateways, eq(gateways.id, sql`coalesce(${meters.gatewayId}, ${alarms.gatewayId})`))
    .where(visibleAlarms(user))
    .groupBy(alarms.status);
  const counts = { active: 0, acknowledged: 0, resolved: 0 };
  for (const r of rows) counts[r.status] = Number(r.n);
  return counts;
}

export async function locateAlarm(id: number): Promise<LocatedAlarm | undefined> {
  return (await locatedAlarms().where(eq(alarms.id, id)).limit(1))[0];
}

/** What a silence can be about. */
export const subjectOf = (a: LocatedAlarm) => ({ ruleId: a.alarm.ruleId, meterId: a.alarm.meterId, siteId: a.siteId, orgId: a.orgId });

/** The alarms this person may see: those of the organisation they act in. */
export const visibleAlarms = (user: Caller | null): SQL | undefined => (isSuper(user) ? undefined : eq(alarmOrgId, user!.orgId ?? -1));
