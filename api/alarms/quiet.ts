// When nobody is told: planned work at a site, and what somebody has silenced
// with a reason. Both hold for the organisation they belong to; the ones that
// belong to nobody are the platform's, and hold for everybody.
import { and, eq, gt, lte } from "drizzle-orm";
import { activeSuppression, type AlarmSubject } from "@contracts/oncall";
import { alarmSuppressions, gateways, maintenanceWindows } from "@db/schema";
import type { MaintenanceWindow, Meter } from "@db/schema";
import { getDb } from "../queries/connection";

export interface Place {
  orgId: number | null;
  siteId: number | null;
}

/** Where a device is: at its own site, else at that of its gateway. */
export async function placeOf(meter: Pick<Meter, "orgId" | "siteId" | "gatewayId">): Promise<Place> {
  if (meter.siteId !== null) return { orgId: meter.orgId, siteId: meter.siteId };
  const [gateway] = await getDb().select({ siteId: gateways.siteId }).from(gateways).where(eq(gateways.id, meter.gatewayId)).limit(1);
  return { orgId: meter.orgId, siteId: gateway?.siteId ?? null };
}

/** Kept for a moment: they are asked about at every measurement that is out of
 *  its limits. Read are also those that begin before the next look. */
const KEPT_MS = 10_000;
let windows: { at: number; rows: MaintenanceWindow[] } | null = null;

export function forgetMaintenance(): void {
  windows = null;
}

/** The maintenance window this place is in, if any. */
export async function maintenanceAt(place: Place, now = Date.now()): Promise<MaintenanceWindow | null> {
  if (!windows || Math.abs(now - windows.at) > KEPT_MS) {
    const rows = await getDb()
      .select()
      .from(maintenanceWindows)
      .where(and(lte(maintenanceWindows.startsAt, new Date(now + KEPT_MS)), gt(maintenanceWindows.endsAt, new Date(now))));
    windows = { at: now, rows };
  }
  return (
    windows.rows.find(
      (w) =>
        w.startsAt.getTime() <= now &&
        w.endsAt.getTime() > now &&
        (w.orgId === null || w.orgId === place.orgId) &&
        (w.siteId === null || w.siteId === place.siteId),
    ) ?? null
  );
}

export interface Silence {
  by: "rule" | "meter" | "site" | "maintenance";
  reason: string;
}

/**
 * Why nobody is to be told about something just now, or null. Asked again
 * before every message: whoever has been called silences what they work on.
 */
export async function silences(now = Date.now()): Promise<(subject: AlarmSubject & Place) => Promise<Silence | null>> {
  const inForce = await getDb()
    .select()
    .from(alarmSuppressions)
    .where(and(lte(alarmSuppressions.startsAt, new Date(now)), gt(alarmSuppressions.endsAt, new Date(now))));
  return async (subject) => {
    const own = inForce.filter((r) => r.orgId === null || r.orgId === subject.orgId);
    const suppression = activeSuppression(own, subject, new Date(now));
    if (suppression) return { by: suppression.scope, reason: suppression.reason };
    const window = await maintenanceAt(subject, now);
    if (window) return { by: "maintenance", reason: (window.note ? `Planned work: ${window.note}` : "Planned work").slice(0, 255) };
    return null;
  };
}
