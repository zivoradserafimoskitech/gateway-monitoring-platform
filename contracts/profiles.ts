// Device profiles: their names, what is worked out from the registers, what the
// numbers of states mean, and which readings control depends on.
import { FormulaError, readFormula } from "./formula";
import { METRIC_KEY_RE, METRIC_NAMES, metricUnit } from "./metric-names";
import type { RegisterDef } from "./modbus";

/**
 * An organisation's own profile is stored under "<name>@<organisation>", so
 * that it clashes neither with the shared library nor with somebody else's, and
 * nobody learns from a clash what others have. People are shown the name.
 */
export const ownModel = (name: string, orgId: number): string => `${name}@${orgId}`;
export const modelName = (model: string): string => model.replace(/@\d+$/, "");

// ─── What a profile says about its devices ───────────────────────────────────

/** A value that the device does not report but that follows from what it does. */
export interface DerivedDef {
  key: string;
  label: string;
  unit: string;
  /** See contracts/formula.ts. */
  formula: string;
  min?: number;
  max?: number;
}

/** How serious a state is: the severity of the alarm it raises. */
export type Level = "info" | "warning" | "critical";
export const LEVELS: Level[] = ["info", "warning", "critical"];

export interface StateText {
  code: number;
  text: string;
  /** None: it is no fault. */
  level?: Level;
}

/** What the numbers of a quantity mean that is no amount but a state. */
export interface StateDef {
  /** Every bit says something for itself: `code` is its place, 0 the lowest. */
  bits?: boolean;
  texts: StateText[];
  /** How serious a number (or bit) is that the list does not have. */
  others?: Level;
}

/** By the key of the quantity. */
export type States = Record<string, StateDef>;

export interface Reads {
  registerMap: RegisterDef[];
  derived: DerivedDef[];
  states: States;
}

/** What a device can say, as it is kept. */
export interface Quantity {
  key: string;
  label: string;
  unit: string;
  min?: number;
  max?: number;
}
export const quantitiesOf = ({ registerMap, derived }: Pick<Reads, "registerMap" | "derived">): Quantity[] => [
  ...registerMap.filter((d) => !d.helper),
  ...derived,
];

/** One state in which a device is, or one of several at once. */
export interface StateNow {
  code: number;
  text: string | null;
  level?: Level;
}

/** What a number says by its definition. Of bits those that are set. */
export function statesIn(def: StateDef, value: number): StateNow[] {
  const number = Math.abs(Math.round(value));
  const codes = def.bits ? Array.from({ length: 32 }, (_, n) => n).filter((n) => Math.floor(number / 2 ** n) % 2 === 1) : [Math.round(value)];
  return codes.map((code) => {
    const known = def.texts.find((t) => t.code === code);
    const level = known ? known.level : def.others;
    return { code, text: known?.text ?? null, ...(level ? { level } : {}) };
  });
}

/** What is different between two numbers of a state. Bits that nothing is known
 *  about say nothing: some devices use one of them as a heartbeat. */
export function comeAndGone(def: StateDef, was: number, value: number): { come: StateNow[]; gone: StateNow[] } {
  const [before, after] = [was, value].map((v) => statesIn(def, v).filter((s) => !def.bits || s.text !== null || s.level !== undefined));
  const only = (these: StateNow[], not: StateNow[]) => these.filter((s) => !not.some((other) => other.code === s.code));
  return { come: only(after, before), gone: only(before, after) };
}

// ─── Whether it makes sense ──────────────────────────────────────────────────

/** What is wrong with a profile, for whoever changes it. */
export class ProfileError extends Error {}

/** The name of a state goes before its number in the record of an alarm. */
const LONGEST_STATE_KEY = 50;

/** Throws a ProfileError or a FormulaError, with the key it is about. */
export function checkReads({ registerMap, derived, states }: Reads): void {
  const known = new Set<string>();
  for (const d of [...registerMap, ...derived]) {
    if (!METRIC_KEY_RE.test(d.key)) throw new ProfileError(`"${d.key}" cannot be the key of a quantity: a letter first, then only letters, digits and _`);
    if (known.has(d.key)) throw new ProfileError(`"${d.key}" is there twice`);
    if (d.min !== undefined && d.max !== undefined && d.min > d.max) throw new ProfileError(`"${d.key}": the lowest possible value is above the highest`);
    if ("formula" in d) {
      const unknown = formulaOf(d).inputs.find((key) => !known.has(key));
      if (unknown !== undefined) throw new ProfileError(`"${d.key}": the formula needs "${unknown}", which is neither a register nor worked out before it`);
      // Everything else counts in the platform's units: reports add them up.
      if (d.key in METRIC_NAMES && d.unit !== metricUnit(d.key)) throw new ProfileError(`"${d.key}" is always in ${metricUnit(d.key) || "no unit"}: convert in the formula`);
    }
    known.add(d.key);
  }
  const kept = new Set(quantitiesOf({ registerMap, derived }).map((q) => q.key));
  for (const [key, def] of Object.entries(states)) {
    if (!kept.has(key)) throw new ProfileError(`States are described for "${key}", which the profile does not have`);
    if (key.length > LONGEST_STATE_KEY) throw new ProfileError(`The key of a state has at most ${LONGEST_STATE_KEY} characters`);
    const codes = new Set<number>();
    for (const { code, text } of def.texts) {
      if (!Number.isInteger(code) || (def.bits && (code < 0 || code > 31))) {
        throw new ProfileError(def.bits ? `"${key}": bits are counted from 0 to 31` : `"${key}": states are whole numbers`);
      }
      if (codes.has(code)) throw new ProfileError(`"${key}": ${code} is there twice`);
      if (text.trim() === "") throw new ProfileError(`"${key}": ${code} has no text`);
      codes.add(code);
    }
  }
}

function formulaOf(d: DerivedDef): ReturnType<typeof readFormula> {
  try {
    return readFormula(d.formula);
  } catch (err) {
    if (err instanceof FormulaError) throw new ProfileError(`"${d.key}": ${err.message}`);
    throw err;
  }
}

/** Each of them after those that its formula needs, as far as that can be. */
export function inOrder(registerMap: RegisterDef[], derived: DerivedDef[]): DerivedDef[] {
  const known = new Set(registerMap.map((d) => d.key));
  const ready = (d: DerivedDef): boolean => {
    try {
      return readFormula(d.formula).inputs.every((key) => known.has(key));
    } catch {
      return false; // checkReads says what is wrong with it
    }
  };
  const sorted: DerivedDef[] = [];
  const rest = [...derived];
  for (let i = rest.findIndex(ready); i >= 0; i = rest.findIndex(ready)) {
    known.add(rest[i].key);
    sorted.push(...rest.splice(i, 1));
  }
  return [...sorted, ...rest];
}

// ─── What control depends on ─────────────────────────────────────────────────

/** A quantity with everything it is made from: its register, or its formula and
 *  what goes into it. */
export function partFor(key: string, { registerMap, derived }: Pick<Reads, "registerMap" | "derived">): Pick<Reads, "registerMap" | "derived"> {
  const needed = new Set([key]);
  // A formula uses only what is before it.
  for (const d of [...derived].reverse()) if (needed.has(d.key)) formulaOf(d).inputs.forEach((input) => needed.add(input));
  return { registerMap: registerMap.filter((d) => needed.has(d.key)), derived: derived.filter((d) => needed.has(d.key)) };
}

/** What automatic control decides by (api/ems/decide.ts). */
const CONTROL_READINGS = ["socPercent", "batteryPowerKw", "activePowerKw"];

/** What a JSON value is divided by goes by the unit (api/ingest/json.ts). */
const inThousandths = (unit: string): boolean => /^(W|var|VA|Wh)$/.test(unit);

/** How a quantity comes about, and nothing of how it is called. */
function reading(key: string, reads: Pick<Reads, "registerMap" | "derived">): string {
  const { registerMap, derived } = partFor(key, reads);
  return JSON.stringify([
    ...registerMap.map((r) => [
      r.key,
      r.noAddress ? null : r.address,
      r.functionCode,
      r.type,
      r.scale,
      r.offset ?? 0,
      r.wordSwap ?? false,
      r.addressStride?.firstUnit,
      r.addressStride?.stride,
      inThousandths(r.unit),
    ]),
    ...derived.map((d) => [d.key, d.formula.replace(/\s+/g, "")]),
  ].sort((a, b) => (a[0]! < b[0]! ? -1 : 1)));
}

/** Which of the readings that control decides by a change would read in
 *  another way. */
export const changedReadings = (before: Pick<Reads, "registerMap" | "derived">, after: Pick<Reads, "registerMap" | "derived">): string[] =>
  CONTROL_READINGS.filter((key) => reading(key, before) !== reading(key, after));
