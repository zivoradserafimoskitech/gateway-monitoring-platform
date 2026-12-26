// How a setpoint in engineering units becomes register words.
//
// Pure: used by the control path, the read-back check, the CSV import and the
// profile editor, so that a register the control path cannot write is refused
// when it is declared, not when a battery is waiting for the command.
import type { RegisterType } from "@contracts/modbus";

export interface ControllableDef {
  address: number;
  /** 6 writes one register, 16 writes several. Default: what the type needs. */
  fc?: 6 | 16;
  min: number;
  max: number;
  /** Register value = setpoint × scale, e.g. 10 → 0.1 units. Negative when the
   *  register counts the other way round from the platform (+ = discharge). */
  scale?: number;
  /** Default: i16 when a register value below zero is possible, else u16. */
  type?: RegisterType;
  /** 32-bit values that arrive low word first (CDAB). */
  wordSwap?: boolean;
  unit?: string;
  description?: string;
}

export type ControllableMap = Record<string, ControllableDef>;

const LIMITS: Record<Exclude<RegisterType, "float32">, [number, number]> = {
  u16: [0, 0xffff],
  i16: [-0x8000, 0x7fff],
  u32: [0, 0xffffffff],
  i32: [-0x80000000, 0x7fffffff],
};

export function setpointType(def: ControllableDef): RegisterType {
  if (def.type) return def.type;
  const scale = def.scale ?? 1;
  return Math.min(def.min * scale, def.max * scale) < 0 ? "i16" : "u16";
}

const isWide = (type: RegisterType): boolean => type === "float32" || type === "u32" || type === "i32";

export interface EncodedSetpoint {
  fc: 6 | 16;
  type: RegisterType;
  /** The number the register holds, before it is split into words. */
  raw: number;
  /** In the order they go on the wire. */
  words: number[];
}

/** Throws when the register cannot hold the value. */
export function encodeSetpoint(def: ControllableDef, value: number): EncodedSetpoint {
  const type = setpointType(def);
  const wide = isWide(type);
  if (wide && def.fc === 6) {
    throw new Error(`a ${type} setpoint takes two registers and needs fc16 — fc6 would overwrite half of it`);
  }
  const scaled = value * (def.scale ?? 1);
  const raw = (type === "float32" ? Math.fround(scaled) : Math.round(scaled)) + 0; // no −0
  if (type !== "float32") {
    const [lo, hi] = LIMITS[type];
    if (raw < lo || raw > hi) throw new Error(`scaled value ${raw} does not fit a ${type} register`);
  }
  const buf = Buffer.alloc(wide ? 4 : 2);
  if (type === "u16") buf.writeUInt16BE(raw);
  else if (type === "i16") buf.writeInt16BE(raw);
  else if (type === "u32") buf.writeUInt32BE(raw);
  else if (type === "i32") buf.writeInt32BE(raw);
  else buf.writeFloatBE(raw);
  const words = wide ? [buf.readUInt16BE(0), buf.readUInt16BE(2)] : [buf.readUInt16BE(0)];
  if (wide && def.wordSwap) words.reverse();
  return { fc: def.fc ?? (wide ? 16 : 6), type, raw, words };
}

/** The number held by `words`, read the way `encodeSetpoint` writes them. */
export function decodeWords(type: RegisterType, words: number[], wordSwap = false): number {
  const order = isWide(type) && wordSwap ? [...words].reverse() : words;
  const buf = Buffer.alloc(order.length * 2);
  order.forEach((w, i) => buf.writeUInt16BE(w & 0xffff, i * 2));
  if (type === "u16") return buf.readUInt16BE(0);
  if (type === "i16") return buf.readInt16BE(0);
  if (type === "u32") return buf.readUInt32BE(0);
  if (type === "i32") return buf.readInt32BE(0);
  return buf.readFloatBE(0);
}

/** Does the register hold what was written? A float may come back rounded. */
export function holdsSetpoint(def: ControllableDef, want: EncodedSetpoint, got: number[]): boolean {
  if (got.length < want.words.length) return false;
  if (want.words.every((w, i) => w === got[i])) return true;
  if (want.type !== "float32") return false;
  const read = decodeWords("float32", got.slice(0, 2), def.wordSwap);
  return Math.abs(read - want.raw) <= Math.max(1e-3, Math.abs(want.raw) * 1e-4);
}

/** Why this declaration cannot be written over its whole range, or null. */
export function controllableProblem(def: ControllableDef): string | null {
  if (!Number.isFinite(def.min) || !Number.isFinite(def.max) || def.min >= def.max) {
    return "min must be less than max";
  }
  if (def.scale !== undefined && (!Number.isFinite(def.scale) || def.scale === 0)) return "scale must be a non-zero number";
  try {
    encodeSetpoint(def, def.min);
    encodeSetpoint(def, def.max);
    return null;
  } catch (err) {
    return err instanceof Error ? err.message : String(err);
  }
}
