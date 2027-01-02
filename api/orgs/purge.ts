// §9.14: the deletion path.
//
// "Delete our data" had no implementation. The nearest thing was removing rows
// by hand in whatever order occurred to whoever was holding the console, which
// is how a tenant ends up deleted from the org table and still present in
// telemetry, alarms and the command audit trail.
//
// Two decisions shape this file.
//
// It is SCHEDULED, not immediate. An irreversible delete of a tenant's entire
// history, executed the instant somebody clicks, has no way back from a
// misclick or a misunderstood ticket. The grace period is the feature, and
// cancelling during it is a supported action rather than a database restore.
//
// And it is ordered and counted. Children go before parents so nothing is
// orphaned, and every table reports how many rows it removed — "we deleted
// your data" is a claim somebody may later have to substantiate.
import { and, eq, inArray, isNotNull, lte, or } from "drizzle-orm";
import { getDb } from "../queries/connection";
import {
  alarmNotifications,
  alarmRules,
  alarmSuppressions,
  apiKeys,
  commands,
  commissioningSignoffs,
  dataExports,
  deviceProfiles,
  deviceRegistrations,
  emsPeakShaving,
  firmwareReleases,
  gateways,
  gridLimits,
  maintenanceWindows,
  meters,
  mfaBackupCodes,
  mfaPendingChallenges,
  notificationChannels,
  oidcLogins,
  oidcProviders,
  onCallShifts,
  orgInvites,
  orgMemberships,
  orgs,
  otaJobs,
  otaRolloutTargets,
  otaRollouts,
  passwordResets,
  reportSchedules,
  sessions,
  sites,
  tariffs,
  users,
  webhookDeliveries,
  webhookSubscriptions,
} from "@db/schema";
import { legacyRole } from "../auth/accounts";
import { evictUserCacheForUser } from "../lib/auth";
import { withLease } from "../lib/leader";
import { bringToRest } from "../control/stop";
import { fleetChanged } from "../ingest/fleet";
import { planUserRemoval } from "./purge-users";
import { forgetDevices, forgetGateways, forgetTariffs, type Counts } from "./removal";

const SWEEP_MS = 60_000;

/** Grace period between requesting a deletion and it becoming irreversible. */
export const DELETION_GRACE_DAYS = parseInt(process.env.ORG_DELETION_GRACE_DAYS || "7", 10);

export function deletionDueAt(now: Date = new Date(), graceDays: number = DELETION_GRACE_DAYS): Date {
  // At least a day, whatever the configuration says. A zero-day grace period
  // is an immediate delete wearing the word "scheduled".
  const days = Number.isFinite(graceDays) && graceDays >= 1 ? Math.floor(graceDays) : 7;
  return new Date(now.getTime() + days * 86_400_000);
}

function affected(res: unknown): number {
  const head = Array.isArray(res) ? res[0] : res;
  return Number((head as { affectedRows?: number } | undefined)?.affectedRows ?? 0);
}

/**
 * Delete everything belonging to one org, children first.
 *
 * Telemetry is removed by device rather than by org because the telemetry
 * table has no org column — it is joined through meters. The largest thing
 * here by a wide margin, and the reason this runs in a background sweep rather
 * than in a request.
 */
export async function purgeOrg(orgId: number): Promise<Counts> {
  const db = getDb();
  const devices = await db.select().from(meters).where(eq(meters.orgId, orgId));
  const hardware = await db.select({ id: gateways.id, uid: gateways.uid }).from(gateways).where(eq(gateways.orgId, orgId));

  // Nobody will be there to stop a battery that is left running.
  const running = await bringToRest(devices, null);
  if (running.length > 0) console.error(`[org-purge] org ${orgId}: not confirmed at rest: ${running.join("; ")}`);
  const counts: Counts = {};
  await forgetDevices(devices.map((m) => m.id), counts);
  await forgetGateways(hardware, counts);

  // Children of org-owned parents, found through the parent.
  await forgetTariffs(counts, eq(tariffs.orgId, orgId));
  const rolloutIds = (await db.select({ id: otaRollouts.id }).from(otaRollouts).where(eq(otaRollouts.orgId, orgId))).map(
    (r) => r.id,
  );
  if (rolloutIds.length > 0) {
    await db.delete(otaRolloutTargets).where(inArray(otaRolloutTargets.rolloutId, rolloutIds));
  }
  const providerIds = (
    await db.select({ id: oidcProviders.id }).from(oidcProviders).where(eq(oidcProviders.orgId, orgId))
  ).map((p) => p.id);
  if (providerIds.length > 0) {
    await db.delete(oidcLogins).where(inArray(oidcLogins.providerId, providerIds));
  }

  // Accounts, decided before the memberships they are decided FROM go away.
  const memberIds = (
    await db.select({ userId: orgMemberships.userId }).from(orgMemberships).where(eq(orgMemberships.orgId, orgId))
  ).map((m) => m.userId);
  const affectedUsers = await db
    .select({ id: users.id, orgId: users.orgId, role: users.role, isSuperadmin: users.isSuperadmin })
    .from(users)
    .where(memberIds.length > 0 ? or(eq(users.orgId, orgId), inArray(users.id, memberIds)) : eq(users.orgId, orgId));
  const affectedIds = affectedUsers.map((u) => u.id);
  const theirMemberships = affectedIds.length
    ? await db
        .select({ userId: orgMemberships.userId, orgId: orgMemberships.orgId, role: orgMemberships.role })
        .from(orgMemberships)
        .where(inArray(orgMemberships.userId, affectedIds))
    : [];
  const disposition = planUserRemoval(
    orgId,
    // Truthy, the same rule as isSuper: a raw driver hands a boolean back as 1.
    affectedUsers.map((u) => ({ ...u, isSuperadmin: Boolean(u.isSuperadmin) })),
    theirMemberships,
  );
  const platformAdmins = new Set(affectedUsers.filter((u) => u.isSuperadmin).map((u) => u.id));
  for (const m of disposition.move) {
    const role = platformAdmins.has(m.userId) ? "admin" : legacyRole(m.role);
    await db.update(users).set({ orgId: m.orgId, role }).where(eq(users.id, m.userId));
  }
  if (disposition.detach.length > 0) {
    await db.update(users).set({ orgId: null }).where(inArray(users.id, disposition.detach));
  }
  for (const id of [...disposition.move.map((m) => m.userId), ...disposition.detach]) evictUserCacheForUser(id);
  // Who was looking at it goes on where they belong; who was signed in by it
  // is signed out.
  await db.update(sessions).set({ actingOrgId: null }).where(eq(sessions.actingOrgId, orgId));
  await db.delete(sessions).where(eq(sessions.limitedToOrgId, orgId));
  counts.usersMoved = disposition.move.length;
  counts.usersDetached = disposition.detach.length;

  // Everything that carries the org directly.
  const byOrg: Array<[string, () => Promise<unknown>]> = [
    ["commands", () => db.delete(commands).where(eq(commands.orgId, orgId))],
    ["alarmNotifications", () => db.delete(alarmNotifications).where(eq(alarmNotifications.orgId, orgId))],
    ["alarmRules", () => db.delete(alarmRules).where(eq(alarmRules.orgId, orgId))],
    ["alarmSuppressions", () => db.delete(alarmSuppressions).where(eq(alarmSuppressions.orgId, orgId))],
    ["onCallShifts", () => db.delete(onCallShifts).where(eq(onCallShifts.orgId, orgId))],
    ["notificationChannels", () => db.delete(notificationChannels).where(eq(notificationChannels.orgId, orgId))],
    ["maintenanceWindows", () => db.delete(maintenanceWindows).where(eq(maintenanceWindows.orgId, orgId))],
    ["webhookDeliveries", () => db.delete(webhookDeliveries).where(eq(webhookDeliveries.orgId, orgId))],
    ["webhookSubscriptions", () => db.delete(webhookSubscriptions).where(eq(webhookSubscriptions.orgId, orgId))],
    ["reportSchedules", () => db.delete(reportSchedules).where(eq(reportSchedules.orgId, orgId))],
    ["gridLimits", () => db.delete(gridLimits).where(eq(gridLimits.orgId, orgId))],
    ["deviceRegistrations", () => db.delete(deviceRegistrations).where(eq(deviceRegistrations.orgId, orgId))],
    ["otaJobs", () => db.delete(otaJobs).where(eq(otaJobs.orgId, orgId))],
    ["apiKeys", () => db.delete(apiKeys).where(eq(apiKeys.orgId, orgId))],
    ["emsPeakShaving", () => db.delete(emsPeakShaving).where(eq(emsPeakShaving.orgId, orgId))],
    ["commissioningSignoffs", () => db.delete(commissioningSignoffs).where(eq(commissioningSignoffs.orgId, orgId))],
    ["otaRollouts", () => db.delete(otaRollouts).where(eq(otaRollouts.orgId, orgId))],
    ["firmwareReleases", () => db.delete(firmwareReleases).where(eq(firmwareReleases.orgId, orgId))],
    // The org's own sign-on provider. Left behind, it would still sign people
    // in — mayLinkAccount checks the provider's org, and that org would be
    // gone — and its client secret would outlive the tenant it belonged to.
    ["oidcProviders", () => db.delete(oidcProviders).where(eq(oidcProviders.orgId, orgId))],
    // §9.11: memberships and outstanding invites. An invite that outlived its
    // org is a link that creates an account in a tenant that no longer exists.
    ["orgInvites", () => db.delete(orgInvites).where(eq(orgInvites.orgId, orgId))],
    ["orgMemberships", () => db.delete(orgMemberships).where(eq(orgMemberships.orgId, orgId))],
    ["sites", () => db.delete(sites).where(eq(sites.orgId, orgId))],
    // Its own; the shared ones have no organisation. Its devices are gone.
    ["deviceProfiles", () => db.delete(deviceProfiles).where(eq(deviceProfiles.orgId, orgId))],
  ];
  for (const [name, run] of byOrg) counts[name] = (counts[name] ?? 0) + affected(await run());
  fleetChanged();

  // Only the accounts that belong nowhere else, and their credentials with
  // them. The audit log is kept on purpose: it is the platform's record, this
  // deletion included, not the tenant's data.
  const removeIds = disposition.remove;
  if (removeIds.length > 0) {
    await db.delete(sessions).where(inArray(sessions.userId, removeIds));
    await db.delete(mfaBackupCodes).where(inArray(mfaBackupCodes.userId, removeIds));
    await db.delete(mfaPendingChallenges).where(inArray(mfaPendingChallenges.userId, removeIds));
    await db.delete(passwordResets).where(inArray(passwordResets.userId, removeIds));
    await db.delete(orgMemberships).where(inArray(orgMemberships.userId, removeIds));
  }
  counts.users = removeIds.length > 0 ? affected(await db.delete(users).where(inArray(users.id, removeIds))) : 0;

  // The export archives last, and their files with them: an export of a
  // deleted tenant is exactly the copy nobody meant to keep.
  const exports_ = await db
    .select({ id: dataExports.id, filePath: dataExports.filePath })
    .from(dataExports)
    .where(eq(dataExports.orgId, orgId));
  if (exports_.length > 0) {
    const fs = await import("node:fs");
    for (const e of exports_) {
      if (e.filePath) {
        try {
          fs.rmSync(e.filePath, { force: true });
        } catch {
          /* the row goes either way; a stale file is not a reason to stop */
        }
      }
    }
    counts.dataExports = affected(await db.delete(dataExports).where(eq(dataExports.orgId, orgId)));
  }

  counts.orgs = affected(await db.delete(orgs).where(eq(orgs.id, orgId)));
  return counts;
}

/** Purge orgs whose grace period has run out. */
export async function deletionSweep(now: Date = new Date()): Promise<{ purged: number }> {
  const db = getDb();
  const due = await db
    .select({ id: orgs.id, name: orgs.name })
    .from(orgs)
    .where(and(isNotNull(orgs.deletionScheduledFor), lte(orgs.deletionScheduledFor, now)))
    .limit(5);
  for (const o of due) {
    const counts = await purgeOrg(o.id);
    // Logged rather than silent: this is the one operation in the system with
    // nothing to inspect afterwards, so the log line is the only record that
    // it happened and what it removed.
    console.warn(`[org-purge] deleted org ${o.id} (${o.name}): ${JSON.stringify(counts)}`);
  }
  return { purged: due.length };
}

let timer: NodeJS.Timeout | null = null;
export function startDeletionLoop(): void {
  if (timer) return;
  timer = setInterval(() => {
    // Leased: two replicas purging the same org would interleave deletes and
    // double-count what they removed, and the counts are the record.
    withLease("org-deletion", () => deletionSweep(), { holdForMs: 6 * 3_600_000 }).catch((e) =>
      console.warn("[org-purge] sweep failed:", e instanceof Error ? e.message : e),
    );
  }, SWEEP_MS);
  timer.unref?.();
}
