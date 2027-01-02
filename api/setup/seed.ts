// What an empty installation needs before anybody can use it: device profiles,
// one organization, and one account that can manage the platform. And what every
// new organization starts with.
import crypto from "node:crypto";
import { and, eq, inArray, isNull } from "drizzle-orm";
import { alarmRules, deviceProfiles, orgMemberships, orgs, users } from "@db/schema";
import type { InsertAlarmRule } from "@db/schema";
import { hashPassword } from "../lib/auth";
import { definitionOf, LIBRARY, upgradeOf, type LibraryProfile } from "../profiles/library";
import type { Db } from "../queries/connection";


// ─── Device profiles ─────────────────────────────────────────────────────────

export interface ProfilesSeeded {
  added: string[];
  /** They had registers that the library has corrected, or nothing was said
   *  about what their states mean. */
  updated: string[];
  /** They have registers that the library has corrected, and a person has to
   *  decide: their devices may be commanded as they are. */
  toLookAt: string[];
}

/** Add the profiles of the library that are missing, and bring the others up to
 *  date where nobody has changed them (api/profiles/library.ts). */
export async function seedProfiles(db: Db, library: LibraryProfile[] = LIBRARY): Promise<ProfilesSeeded> {
  const shared = await db
    .select()
    .from(deviceProfiles)
    .where(and(isNull(deviceProfiles.orgId), inArray(deviceProfiles.model, library.map((p) => p.model))));
  const result: ProfilesSeeded = { added: [], updated: [], toLookAt: [] };
  for (const p of library) {
    const stored = shared.find((s) => s.model === p.model);
    if (!stored) {
      await db.insert(deviceProfiles).ignore().values({
        ...definitionOf(p),
        model: p.model,
        label: p.label,
        brand: p.brand,
        deviceType: p.deviceType,
        protocol: p.protocol,
        controllable: p.controllable ?? null,
      });
      result.added.push(p.model);
      continue;
    }
    const upgrade = upgradeOf(stored, p);
    if (upgrade === "ask") result.toLookAt.push(p.model);
    else if (upgrade) {
      await db.update(deviceProfiles).set(upgrade).where(eq(deviceProfiles.id, stored.id));
      result.updated.push(p.model);
    }
  }
  return result;
}

// ─── First organization and platform administrator ───────────────────────────

export interface AdminSeed {
  email: string;
  name: string;
  /** Unset = generate one and return it, so it can be shown exactly once. */
  password?: string;
  orgName: string;
  /** Make an EXISTING account with this email a platform administrator. */
  promote?: boolean;
}

export interface AdminSeedResult {
  status: "created" | "promoted" | "exists";
  email: string;
  orgId: number;
  /** Only when it was generated here. */
  generatedPassword?: string;
}

// ─── Alarm rules ─────────────────────────────────────────────────────────────

/** The limits of the public grid at low voltage (EN 50160): 230 V ± 10 % and
 *  50 Hz ± 1 %. A minute long, as a motor that starts is no reason to call. */
export const GRID_RULES: Array<Pick<InsertAlarmRule, "name" | "metric" | "operator" | "threshold" | "severity">> = [
  ...["L1", "L2", "L3"].flatMap((phase) => [
    { name: `Overvoltage ${phase}`, metric: `voltage${phase}`, operator: "gt" as const, threshold: 253, severity: "warning" as const },
    { name: `Undervoltage ${phase}`, metric: `voltage${phase}`, operator: "lt" as const, threshold: 207, severity: "warning" as const },
  ]),
  { name: "Frequency high", metric: "frequencyHz", operator: "gt", threshold: 50.5, severity: "info" },
  { name: "Frequency low", metric: "frequencyHz", operator: "lt", threshold: 49.5, severity: "info" },
];

/** The rules an organization starts with, to be changed or removed by it.
 *  Without those that the platform has for everybody: they would only call
 *  people a second time. */
export async function seedRules(db: Pick<Db, "select" | "insert">, orgId: number): Promise<void> {
  const shared = await db
    .select({ metric: alarmRules.metric, operator: alarmRules.operator })
    .from(alarmRules)
    .where(and(isNull(alarmRules.orgId), isNull(alarmRules.meterId), eq(alarmRules.enabled, true)));
  const missing = GRID_RULES.filter((r) => !shared.some((s) => s.metric === r.metric && s.operator === r.operator));
  if (missing.length > 0) await db.insert(alarmRules).values(missing.map((r) => ({ ...r, durationSec: 60, orgId })));
}

/** A new organization, with what it starts with. */
export async function createOrg(db: Db, name: string): Promise<number> {
  return db.transaction(async (tx) => {
    const [org] = await tx.insert(orgs).values({ name }).$returningId();
    await seedRules(tx, org.id);
    return org.id;
  });
}

async function firstOrg(db: Db, name: string): Promise<number> {
  const have = await db.select({ id: orgs.id }).from(orgs).orderBy(orgs.id).limit(1);
  return have[0]?.id ?? (await createOrg(db, name));
}

/**
 * The first account used to be created with role "admin" and nothing else: no
 * organization and no superadmin flag. It could sign in and then manage
 * nothing — every list is scoped to the caller's organization, and creating an
 * organization needs a superadmin, which nobody was. The way out was a manual
 * UPDATE in the database.
 */
export async function seedAdmin(db: Db, seed: AdminSeed): Promise<AdminSeedResult> {
  const email = seed.email.trim().toLowerCase();
  const existing = (await db.select().from(users).where(eq(users.email, email)).limit(1))[0];
  if (existing && !seed.promote) {
    return { status: "exists", email, orgId: existing.orgId ?? 0 };
  }
  if (seed.password !== undefined && seed.password.length < 8) {
    throw new Error("ADMIN_PASSWORD must be at least 8 characters");
  }
  const orgId = existing?.orgId ?? (await firstOrg(db, seed.orgName));
  let userId: number;
  let generatedPassword: string | undefined;
  if (existing) {
    userId = existing.id;
    await db.update(users).set({ role: "admin", isSuperadmin: true, disabled: 0, orgId }).where(eq(users.id, userId));
  } else {
    if (seed.password === undefined) generatedPassword = crypto.randomBytes(12).toString("base64url");
    const ins = await db
      .insert(users)
      .values({
        email,
        name: seed.name,
        passwordHash: await hashPassword(seed.password ?? generatedPassword!),
        // It is printed, so it stays in a terminal and in the container's log.
        mustChangePassword: generatedPassword !== undefined,
        role: "admin",
        isSuperadmin: true,
        orgId,
      })
      .$returningId();
    userId = ins[0].id;
  }
  await db
    .insert(orgMemberships)
    .values({ userId, orgId, role: "admin" })
    .onDuplicateKeyUpdate({ set: { role: "admin" } });
  return { status: existing ? "promoted" : "created", email, orgId, generatedPassword };
}

/** Is there anybody who can create organizations and see the whole platform? */
export async function hasPlatformAdmin(db: Db): Promise<boolean> {
  const rows = await db
    .select({ id: users.id })
    .from(users)
    .where(and(eq(users.isSuperadmin, true), eq(users.disabled, 0)))
    .limit(1);
  return rows.length > 0;
}

export const NO_PLATFORM_ADMIN =
  "no active platform administrator exists — nobody can manage organizations. " +
  "Promote an account with: ADMIN_EMAIL=<email> node dist/db-setup.js --promote-admin";
