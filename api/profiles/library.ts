// The profiles the platform comes with, and what becomes of them in an
// installation: whether a profile in the database still has registers that the
// library has corrected since.
import crypto from "node:crypto";
import { readFormula } from "@contracts/formula";
import { DEFAULT_REGISTER_MAPS, type RegisterDef } from "@contracts/modbus";
import { changedReadings, quantitiesOf, type DerivedDef, type Reads, type States } from "@contracts/profiles";
import { DEVICE_PROFILE_LIBRARY } from "@db/device-profile-library";
import { PROFILE_HISTORY } from "@db/profile-history";
import type { DeviceProfile, InsertDeviceProfile } from "@db/schema";
import { SUNSPEC_PROFILES, type SunspecProfileEntry } from "@db/sunspec-profiles";
import { parseJson } from "../queries/json";

export type LibraryProfile = SunspecProfileEntry;

const METERS: LibraryProfile[] = (
  [
    { model: "SEM2250", label: "SEM2250 single-phase meter (default map)" },
    { model: "SEM3250", label: "SEM3250 three-phase meter (default map)" },
    { model: "PEM3000", label: "PEM3000 three-phase meter (default map)" },
  ] as const
).map((m) => ({
  ...m,
  brand: "VoltTrade",
  deviceType: "meter",
  protocol: "rtu",
  source: "template",
  notes: "Default float32 input-register layout; verify against vendor protocol document.",
  registerMap: DEFAULT_REGISTER_MAPS[m.model],
}));

export const LIBRARY: LibraryProfile[] = [...METERS, ...DEVICE_PROFILE_LIBRARY, ...SUNSPEC_PROFILES];

/** The same for the same registers, however a database has put down the JSON. */
export function fingerprint(registers: RegisterDef[]): string {
  const sorted = (x: unknown): unknown =>
    x !== null && typeof x === "object"
      ? Object.fromEntries(
          Object.entries(x)
            .filter(([, v]) => v !== undefined)
            .sort(([a], [b]) => (a < b ? -1 : 1))
            .map(([k, v]) => [k, sorted(v)]),
        )
      : x;
  return crypto.createHash("sha256").update(JSON.stringify(registers.map(sorted))).digest("hex").slice(0, 12);
}

/** What a stored profile reads, as it is there. */
export const readsOf = (p: Pick<DeviceProfile, "registerMap" | "derived" | "states">): Reads => ({
  registerMap: parseJson<RegisterDef[]>(p.registerMap) ?? [],
  derived: parseJson<DerivedDef[]>(p.derived) ?? [],
  states: parseJson<States>(p.states) ?? {},
});

/** What the library says about how a device is read. Whether, and how, it can
 *  be commanded is not part of it. */
export const definitionOf = (p: LibraryProfile) => ({
  source: p.source,
  sourceUrl: p.sourceUrl ?? null,
  sourceDocument: p.sourceDocument ?? null,
  notes: p.notes ?? null,
  registerMap: p.registerMap,
  derived: p.derived ?? null,
  states: p.states ?? null,
});

type Stored = Pick<DeviceProfile, "model" | "orgId" | "brand" | "registerMap" | "derived" | "states">;

export interface Origin {
  profile: LibraryProfile;
  /** Its registers are as they once were in the library, and the library has
   *  corrected them or can say more about them. Otherwise somebody has changed
   *  them. */
  outdated: boolean;
}

/** The profile of the library that this one is, or is a copy of, when it is not
 *  the same any more. */
export function originOf(stored: Stored): Origin | null {
  const is = fingerprint(parseJson<RegisterDef[]>(stored.registerMap) ?? []);
  const once = LIBRARY.filter((p) => PROFILE_HISTORY[p.model]?.includes(is));
  const named = stored.orgId === null ? LIBRARY.find((p) => p.model === stored.model) : undefined;
  const profile = once.find((p) => p === named) ?? once.find((p) => p.brand === stored.brand) ?? once.at(0);
  if (!profile) return named ? { profile: named, outdated: false } : null;
  const more = (stored.derived === null && profile.derived !== undefined) || (stored.states === null && profile.states !== undefined);
  return is !== PROFILE_HISTORY[profile.model].at(-1) || more ? { profile, outdated: true } : null;
}

/**
 * What a profile of the shared library gets when the platform is upgraded.
 *
 * Registers that are as the library once had them are corrected, unless devices
 * may be commanded by them: their profile has been verified, or somebody is at
 * it, and a person decides. The registers somebody has entered stay, and what the
 * library knows about them is added as long as nobody has said anything else.
 */
export function upgradeOf(stored: DeviceProfile, library: LibraryProfile): Partial<InsertDeviceProfile> | "ask" | null {
  const is = readsOf(stored);
  const history = PROFILE_HISTORY[library.model] ?? [];
  const print = fingerprint(is.registerMap);
  if (history.includes(print) && print !== history.at(-1)) {
    if (stored.verificationStatus !== "draft" || stored.allowUnverifiedControl) return "ask";
    const becomes = definitionOf(library);
    const turned = changedReadings(is, readsOf(becomes as DeviceProfile)).includes("batteryPowerKw");
    return { ...becomes, ...(turned ? { dischargePositive: null } : {}) };
  }
  const added: Partial<InsertDeviceProfile> = {};
  if (stored.derived === null && library.derived) {
    const fits = derivedFor(is.registerMap, library.derived, stored.dischargePositive === null);
    if (fits.length > 0) added.derived = is.derived = fits;
  }
  if (stored.states === null && library.states) {
    const there = new Set(quantitiesOf(is).map((q) => q.key));
    const fits = Object.entries(library.states).filter(([key]) => there.has(key));
    if (fits.length > 0) added.states = Object.fromEntries(fits);
  }
  return Object.keys(added).length > 0 ? added : null;
}

/** Those that can be worked out from these registers. */
function derivedFor(registers: RegisterDef[], derived: DerivedDef[], directionOpen: boolean): DerivedDef[] {
  const fits: DerivedDef[] = [];
  for (const d of derived) {
    // Which way round a battery counts is recorded for what was there then.
    if (d.key === "batteryPowerKw" && !directionOpen) continue;
    const there = [...registers, ...fits].map((x) => x.key);
    if (!there.includes(d.key) && readFormula(d.formula).inputs.every((input) => there.includes(input))) fits.push(d);
  }
  return fits;
}
