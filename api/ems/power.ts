// What a battery or an inverter can be told, and which registers say it.
//
// The platform thinks in one number per battery: kW, positive = discharge.
// Devices take it in different shapes — one signed register, a register for
// each direction, watts instead of kilowatts. That translation is here and
// nowhere else, because each strategy doing its own is how a battery with two
// registers went on charging after it had been told to stop.
import type { ControllableDef, ControllableMap } from "../control/encode";

export interface RegisterWrite {
  key: string;
  value: number;
}

export interface PowerChannel {
  /** kW the battery accepts, positive = discharge. 0 is always in between. */
  minKw: number;
  maxKw: number;
  /** The writes for a power, in the order in which they have to be made. */
  writes(kw: number): RegisterWrite[];
}

/** One register for both directions, by the names profiles use for it. */
const SIGNED_KEYS = [
  "chargeDischargePowerKw",
  "activePowerSetpointKw",
  "batteryPowerSetpointKw",
  "batteryPowerKw",
  "activePowerKw",
];

const unitsPerKw = (def: ControllableDef): number => (def.unit?.toLowerCase() === "w" ? 1000 : 1);
const canRest = (def: ControllableDef): boolean => def.min <= 0 && def.max >= 0;
const clean = (v: number): number => Math.round(v * 1e6) / 1e6 + 0;

function signedChannel(key: string, def: ControllableDef): PowerChannel {
  const per = unitsPerKw(def);
  return {
    minKw: def.min / per,
    maxKw: def.max / per,
    writes: (kw) => [{ key, value: clean(kw * per) }],
  };
}

/**
 * How to command a battery's power, or null when its profile does not say it
 * unambiguously. There is no guessing: the first writable register of a
 * battery may as well be a protection threshold.
 */
export function powerChannel(map: ControllableMap): PowerChannel | null {
  const signed = SIGNED_KEYS.find((k) => map[k] && canRest(map[k]));
  if (signed) return signedChannel(signed, map[signed]);

  const charge = map.chargePowerKw && canRest(map.chargePowerKw) ? map.chargePowerKw : null;
  const discharge = map.dischargePowerKw && canRest(map.dischargePowerKw) ? map.dischargePowerKw : null;
  if (charge || discharge) {
    const set = (key: string, def: ControllableDef | null, kw: number): RegisterWrite[] =>
      def ? [{ key, value: clean(kw * unitsPerKw(def)) }] : [];
    return {
      minKw: charge ? -charge.max / unitsPerKw(charge) + 0 : 0,
      maxKw: discharge ? discharge.max / unitsPerKw(discharge) : 0,
      // The other direction goes to zero first, so that the two never add up.
      writes: (kw) =>
        kw < 0
          ? [...set("dischargePowerKw", discharge, 0), ...set("chargePowerKw", charge, -kw)]
          : [...set("chargePowerKw", charge, 0), ...set("dischargePowerKw", discharge, kw)],
    };
  }

  // A name of the vendor's own is accepted when it can only mean one thing.
  const powers = Object.entries(map).filter(
    ([key, def]) => /^k?w$/i.test(def.unit ?? "") && canRest(def) && !/limit|max|min/i.test(key),
  );
  return powers.length === 1 ? signedChannel(...powers[0]) : null;
}

/**
 * The same map for a device that charges when it is told to discharge: a signed
 * register counts the other way round, and of two registers each has the
 * other's name. Null when the power cannot be set at all.
 */
export function turnedAround(map: ControllableMap): ControllableMap | null {
  const channel = powerChannel(map);
  if (!channel) return null;
  const { chargePowerKw: charge, dischargePowerKw: discharge, ...rest } = map;
  const [{ key }] = channel.writes(0);
  if (key !== "chargePowerKw" && key !== "dischargePowerKw") {
    return { ...map, [key]: { ...map[key], scale: -(map[key].scale ?? 1) } };
  }
  return { ...rest, ...(discharge && { chargePowerKw: discharge }), ...(charge && { dischargePowerKw: charge }) };
}

/** The register that limits an inverter's production, as % of rated power. */
export const LIMIT_KEY = "activePowerLimitPct";

export interface LimitChannel {
  minPct: number;
  maxPct: number;
  /** The smallest step the register can express. */
  stepPct: number;
}

export function limitChannel(map: ControllableMap): LimitChannel | null {
  const def = map[LIMIT_KEY];
  if (!def) return null;
  return { minPct: def.min, maxPct: def.max, stepPct: 1 / Math.abs(def.scale ?? 1) };
}

/** Rounded down to what the register can express: a limit is never exceeded
 *  by rounding. */
export function toLimitPct(kw: number, ratedKw: number, channel: LimitChannel): number {
  const pct = (kw / ratedKw) * 100;
  if (pct >= channel.maxPct) return channel.maxPct;
  const steps = Math.floor(pct / channel.stepPct + 1e-9);
  return Math.max(channel.minPct, clean(steps * channel.stepPct));
}

/**
 * Every write that brings a device to a standstill: all power setpoints and
 * the production limit to zero. For an emergency stop, which must not depend
 * on which strategy, or which person, set the device going.
 *
 * Settings that merely bound the power stay as they are. Nobody would put them
 * back when the stop is released.
 */
export function standstillWrites(map: ControllableMap): RegisterWrite[] {
  const setsPower = (key: string, def: ControllableDef): boolean =>
    (/power/i.test(key) || /^k?w$/i.test(def.unit ?? "")) && !/limit|max|min|factor/i.test(key);
  return Object.entries(map)
    .filter(([key, def]) => canRest(def) && (key === LIMIT_KEY || setsPower(key, def)))
    .map(([key]) => ({ key, value: 0 }));
}
