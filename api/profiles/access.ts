// Whose a device profile is. One without an organisation belongs to the shared
// library: everybody uses it, and only a platform administrator changes it,
// because it decides which registers everybody's commands are written to. An
// organisation's own profiles are seen, used and changed by that organisation.
import { and, eq, isNull, or, type SQL } from "drizzle-orm";
import { TRPCError } from "@trpc/server";
import { modelName, ownModel } from "@contracts/profiles";
import { deviceProfiles } from "@db/schema";
import type { DeviceProfile } from "@db/schema";
import { getDb } from "../queries/connection";
import { isSuper, type Caller } from "../lib/org-scope";

/** The profiles the devices of an organisation can have. */
const usableBy = (orgId: number | null): SQL =>
  orgId === null ? isNull(deviceProfiles.orgId) : or(isNull(deviceProfiles.orgId), eq(deviceProfiles.orgId, orgId))!;

export const visibleProfiles = (user: Caller | null): SQL | undefined => (isSuper(user) ? undefined : usableBy(user!.orgId));

export const mayChange = (user: Caller | null, profile: Pick<DeviceProfile, "orgId">): boolean =>
  isSuper(user) || (profile.orgId !== null && profile.orgId === user!.orgId);

export async function findProfile(user: Caller | null, id: number): Promise<DeviceProfile> {
  const [profile] = await getDb().select().from(deviceProfiles).where(and(eq(deviceProfiles.id, id), visibleProfiles(user))).limit(1);
  if (!profile) throw new TRPCError({ code: "NOT_FOUND", message: "Profile not found" });
  return profile;
}

export async function profileToChange(user: Caller | null, id: number): Promise<DeviceProfile> {
  const profile = await findProfile(user, id);
  if (!mayChange(user, profile)) {
    throw new TRPCError({
      code: "FORBIDDEN",
      message: "This profile is in the shared library, which only a platform administrator changes. Make your own copy of it and change that.",
    });
  }
  return profile;
}

const unknown = (model: string): TRPCError =>
  new TRPCError({ code: "BAD_REQUEST", message: `There is no device profile "${modelName(model)}"` });

/** The profile of this model, if this person may see it. */
export async function profileNamed(user: Caller | null, model: string): Promise<DeviceProfile> {
  const [profile] = await getDb().select().from(deviceProfiles).where(and(eq(deviceProfiles.model, model), visibleProfiles(user))).limit(1);
  if (!profile) throw unknown(model);
  return profile;
}

/** The profile of this model, for a device of this organisation. A device
 *  without one would be read with a map that is not its own. */
export async function profileFor(model: string, orgId: number | null): Promise<DeviceProfile> {
  const [profile] = await getDb().select().from(deviceProfiles).where(and(eq(deviceProfiles.model, model), usableBy(orgId))).limit(1);
  if (!profile) throw unknown(model);
  return profile;
}

/** Whose a new profile is, and the model under which it is stored: the
 *  organisation's own, or the library's when it is made for the whole platform. */
export function placeOfNew(user: Caller | null, name: string): Pick<DeviceProfile, "model" | "orgId"> {
  if (isSuper(user)) return { model: name, orgId: null };
  const orgId = user!.orgId;
  if (orgId === null) throw new TRPCError({ code: "BAD_REQUEST", message: "Choose an organization first" });
  return { model: ownModel(name, orgId), orgId };
}

export const nameTaken = (name: string): TRPCError =>
  new TRPCError({ code: "CONFLICT", message: `There already is a profile with the name "${name}"` });
