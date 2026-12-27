// What an empty installation needs before anybody can use it: device profiles,
// one organization, and one account that can manage the platform. And what every
// new organization starts with.
import crypto from "node:crypto";
import { and, eq, inArray, isNull } from "drizzle-orm";
import { DEFAULT_REGISTER_MAPS } from "@contracts/modbus";
import { alarmRules, deviceProfiles, orgMemberships, orgs, users } from "@db/schema";
import type { InsertAlarmRule, InsertDeviceProfile } from "@db/schema";
import { DEVICE_PROFILE_LIBRARY } from "@db/device-profile-library";
import { SUNSPEC_PROFILES, type SunspecProfileEntry } from "@db/sunspec-profiles";
import { hashPassword } from "../lib/auth";
import type { Db } from "../queries/connection";


// ─── Device profiles ─────────────────────────────────────────────────────────

const METER_PROFILES: SunspecProfileEntry[] = [
  { model: "SEM2250", label: "SEM2250 single-phase meter (default map)" },
  { model: "SEM3250", label: "SEM3250 three-phase meter (default map)" },
  { model: "PEM3000", label: "PEM3000 three-phase meter (default map)" },
].map((m) => ({
  ...m,
  brand: "VoltTrade",
  deviceType: "meter" as const,
  protocol: "rtu" as const,
  source: "template" as const,
  notes: "Default float32 input-register layout; verify against vendor protocol document.",
  registerMap: DEFAULT_REGISTER_MAPS[m.model as keyof typeof DEFAULT_REGISTER_MAPS],
}));

export const BUILTIN_PROFILES: SunspecProfileEntry[] = [...METER_PROFILES, ...DEVICE_PROFILE_LIBRARY, ...SUNSPEC_PROFILES];

/** The columns a refresh may overwrite. */
const definition = (p: SunspecProfileEntry) => ({
  label: p.label,
  brand: p.brand,
  deviceType: p.deviceType,
  protocol: p.protocol,
  source: p.source,
  sourceUrl: p.sourceUrl ?? null,
  notes: p.notes ?? null,
  registerMap: p.registerMap,
  faultCodes: p.faultCodes ?? null,
  ...(p.controllable !== undefined ? { controllable: p.controllable } : {}),
  ...(p.sourceDocument !== undefined ? { sourceDocument: p.sourceDocument } : {}),
});

/**
 * Insert the built-in profiles that are missing. Existing rows are the
 * operator's configuration and are left alone; `refresh` overwrites their
 * definition with the library's, but never their verification status — that is
 * earned on hardware, and a seed must neither grant nor revoke it.
 */
export async function seedProfiles(
  db: Db,
  opts: { refresh?: boolean; profiles?: SunspecProfileEntry[] } = {},
): Promise<{ inserted: number; refreshed: number; untouched: number }> {
  const wanted = opts.profiles ?? BUILTIN_PROFILES;
  const present = new Set(
    (
      await db
        .select({ model: deviceProfiles.model })
        .from(deviceProfiles)
        .where(inArray(deviceProfiles.model, wanted.map((p) => p.model)))
    ).map((r) => r.model),
  );
  const missing = wanted.filter((p) => !present.has(p.model));
  if (missing.length > 0) {
    await db.insert(deviceProfiles).values(
      missing.map(
        (p): InsertDeviceProfile => ({
          model: p.model,
          ...definition(p),
          verificationStatus: p.verificationStatus ?? "draft",
        }),
      ),
    );
  }
  const existing = wanted.filter((p) => present.has(p.model));
  if (opts.refresh) {
    for (const p of existing) await db.update(deviceProfiles).set(definition(p)).where(eq(deviceProfiles.model, p.model));
  }
  return {
    inserted: missing.length,
    refreshed: opts.refresh ? existing.length : 0,
    untouched: opts.refresh ? 0 : existing.length,
  };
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
