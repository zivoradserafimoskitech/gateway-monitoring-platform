// What automation can do with a device, by its profile: asked before planning
// for it, and shown where it is set up — better there than found out later.
import { deviceProfiles } from "@db/schema";
import type { ControllableMap } from "../control/encode";
import { limitChannel, powerChannel, type PowerChannel } from "./power";

/** To select with a join on the device's profile. */
export const abilityColumns = {
  controllable: deviceProfiles.controllable,
  verification: deviceProfiles.verificationStatus,
  override: deviceProfiles.allowUnverifiedControl,
};

export interface Abilities {
  /** null = its power cannot be set. */
  power: Pick<PowerChannel, "minKw" | "maxKw"> | null;
  canBeLimited: boolean;
  /** Setpoints are refused while the profile has not been tried on a device. */
  allowed: boolean;
}

export function abilities(profile: { controllable: unknown; verification: string | null; override: boolean | null }): Abilities {
  const map = (profile.controllable ?? {}) as ControllableMap;
  const power = powerChannel(map);
  return {
    power: power && { minKw: power.minKw, maxKw: power.maxKw },
    canBeLimited: limitChannel(map) !== null,
    allowed: profile.verification !== null && (profile.verification !== "draft" || profile.override === true),
  };
}
