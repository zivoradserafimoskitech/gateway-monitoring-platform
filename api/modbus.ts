// Minimal Modbus RTU codec for the C30 transparent channel.
// Frames travel as raw binary inside MQTT payloads (d2g/{uid} up, g2d/{uid} down).
import { shiftedAddress, type RegisterDef, type RegisterType } from "@contracts/modbus";
import type { Decoded } from "./telemetry/types";

export function crc16(buf: Buffer): number {
  let crc = 0xffff;
  for (const byte of buf) {
    crc ^= byte;
    for (let i = 0; i < 8; i++) {
      crc = crc & 1 ? (crc >> 1) ^ 0xa001 : crc >> 1;
    }
  }
  return crc;
}

export function buildReadRequest(
  slave: number,
  functionCode: 3 | 4,
  startAddress: number,
  quantity: number,
): Buffer {
  const body = Buffer.alloc(6);
  body.writeUInt8(slave, 0);
  body.writeUInt8(functionCode, 1);
  body.writeUInt16BE(startAddress, 2);
  body.writeUInt16BE(quantity, 4);
  const crc = crc16(body);
  const frame = Buffer.alloc(8);
  body.copy(frame, 0);
  frame.writeUInt16LE(crc, 6);
  return frame;
}

/** Write registers: fc 6 for one, fc 16 for several. */
export function buildWriteRequest(slave: number, functionCode: 6 | 16, address: number, words: number[]): Buffer {
  const body = Buffer.alloc(functionCode === 6 ? 6 : 7 + words.length * 2);
  body.writeUInt8(slave, 0);
  body.writeUInt8(functionCode, 1);
  body.writeUInt16BE(address, 2);
  if (functionCode === 6) body.writeUInt16BE(words[0], 4);
  else {
    body.writeUInt16BE(words.length, 4);
    body.writeUInt8(words.length * 2, 6);
    words.forEach((w, i) => body.writeUInt16BE(w, 7 + i * 2));
  }
  const crc = Buffer.alloc(2);
  crc.writeUInt16LE(crc16(body));
  return Buffer.concat([body, crc]);
}

export interface ParsedResponse {
  slave: number;
  functionCode: number;
  exception?: number;
  data?: Buffer; // register payload bytes (after byte-count)
  /** Answer to a write: the address, and the value (fc 6) or count (fc 16). */
  echo?: { address: number; value: number };
}

export function parseResponse(frame: Buffer): ParsedResponse | null {
  if (frame.length < 5) return null;
  const body = frame.subarray(0, frame.length - 2);
  const expectedCrc = frame.readUInt16LE(frame.length - 2);
  if (crc16(body) !== expectedCrc) return null;

  const slave = frame.readUInt8(0);
  const functionCode = frame.readUInt8(1);
  if (functionCode & 0x80) {
    return { slave, functionCode: functionCode & 0x7f, exception: frame.readUInt8(2) };
  }
  if (functionCode === 6 || functionCode === 16) {
    if (frame.length !== 8) return null;
    return { slave, functionCode, echo: { address: frame.readUInt16BE(2), value: frame.readUInt16BE(4) } };
  }
  const byteCount = frame.readUInt8(2);
  if (frame.length < 3 + byteCount + 2) return null;
  return { slave, functionCode, data: frame.subarray(3, 3 + byteCount) };
}

function wordsOf(type: RegisterDef["type"]): number {
  return type === "float32" || type === "u32" || type === "i32" ? 2 : 1;
}

// Span of registers needed to cover a map, capped to Modbus' 125-register limit.
export function registerSpan(map: RegisterDef[]): { start: number; quantity: number } | null {
  if (map.length === 0) return null;
  const start = Math.min(...map.map((r) => r.address));
  const end = Math.max(...map.map((r) => r.address + wordsOf(r.type)));
  const quantity = end - start;
  if (quantity > 125) return null;
  return { start, quantity };
}

export interface DeviceAddress {
  host: string | null;
  unitId: number | null;
  modbusAddress: number;
}

/** The address of a device on its bus or behind its host: a directly connected
 *  one has only a slot number in modbus_address. */
export const busAddress = (d: DeviceAddress): number => (d.host ? (d.unitId ?? d.modbusAddress) : d.modbusAddress);

/** The register map of a device, at the addresses where its unit has them
 *  (RegisterDef.addressStride). */
export function mapForUnit(map: RegisterDef[], meter: DeviceAddress): RegisterDef[] {
  if (!map.some((d) => d.addressStride)) return map;
  const unitId = busAddress(meter);
  return map.map((d) => ({ ...d, address: shiftedAddress(d, unitId) }));
}

// ─── Read-block planning (shared by the TCP poller and the C30 path) ────────
// Moved out of api/poller/service.ts (Wave 4 / C30 T2): the C30 transparent
// channel needs the same block list — both to issue one read request per block
// (profiles wider than the 125-register span limit) and to attribute
// unsolicited response frames to a block by byte count.
export const MAX_BLOCK_WORDS = 120; // Modbus spec limit is 125 registers per read
export const MAX_GAP_WORDS = 8;

export interface Block {
  functionCode: 3 | 4;
  start: number; // PDU address
  words: number;
  defs: RegisterDef[];
}

// Group a register map into minimal read blocks.
export function buildBlocks(map: RegisterDef[]): Block[] {
  const wordsOfT = (t: RegisterDef["type"]) => (t === "float32" || t === "u32" || t === "i32" ? 2 : 1);
  const blocks: Block[] = [];
  for (const fc of [3, 4] as const) {
    const defs = map
      .filter((d) => d.functionCode === fc)
      .sort((a, b) => a.address - b.address);
    let cur: Block | null = null;
    for (const def of defs) {
      const w = wordsOfT(def.type);
      const end = def.address + w;
      if (cur && def.address - (cur.start + cur.words) <= MAX_GAP_WORDS && end - cur.start <= MAX_BLOCK_WORDS) {
        cur.words = end - cur.start;
        cur.defs.push(def);
      } else {
        cur = { functionCode: fc, start: def.address, words: w, defs: [def] };
        blocks.push(cur);
      }
    }
  }
  return blocks;
}

// Reverses 16-bit word ORDER within a field: [w0,w1] -> [w1,w0] (CDAB -> ABCD).
function swapWords(buf: Buffer, offset: number, size: number): Buffer {
  const out = Buffer.alloc(size);
  const words = size / 2;
  for (let w = 0; w < words; w++) {
    buf.copy(out, w * 2, offset + (words - 1 - w) * 2, offset + (words - w) * 2);
  }
  return out;
}

/** What a register holds when the device has no value for it: the convention of
 *  SunSpec, which most makers follow. An SMA inverter at night would deliver
 *  two million kW otherwise. */
const NO_VALUE: Record<RegisterType, number> = { u16: 0xffff, i16: -0x8000, u32: 0xffffffff, i32: -0x80000000, float32: NaN };

/**
 * Decode the RAW (unscaled) value of one register def out of a read-block
 * buffer. Extracted from decodeRegisters (Wave 5 / T2) so the profile-import
 * preview can show raw next to scaled — a wrong scale is obvious when
 * socPercent reads 6553.5. Task 3's bench verification polls keys the same way.
 */
export function decodeRawValue(def: RegisterDef, data: Buffer, baseAddress: number): number | undefined {
  const size = wordsOf(def.type) * 2;
  const offset = (def.address - baseAddress) * 2;
  if (offset < 0 || offset + size > data.length) return undefined;
  const view = def.wordSwap && size === 4 ? swapWords(data, offset, size) : data;
  const off = def.wordSwap && size === 4 ? 0 : offset;
  switch (def.type) {
    case "float32":
      return view.readFloatBE(off);
    case "u32":
      return view.readUInt32BE(off);
    case "i32":
      return view.readInt32BE(off);
    case "u16":
      return view.readUInt16BE(off);
    case "i16":
      return view.readInt16BE(off);
  }
}

/**
 * The platform counts a battery's power as + = discharge. A device that counts
 * the other way round (device_profiles.discharge_positive = false) has the
 * value turned as it is read, so that nothing further on needs to know.
 */
export function inPlatformSign(map: RegisterDef[], dischargePositive: boolean | null): RegisterDef[] {
  if (dischargePositive !== false) return map;
  const turned = (v: number | undefined): number | undefined => (v === undefined ? undefined : -v);
  return map.map((d) =>
    d.key === "batteryPowerKw" ? { ...d, scale: -d.scale, offset: turned(d.offset), min: turned(d.max), max: turned(d.min) } : d,
  );
}

/** The values of those registers that are in `data`, which begins at
 *  `baseAddress`. */
export function decodeRegisters(map: RegisterDef[], data: Buffer, baseAddress: number): Decoded {
  const out: Decoded = { values: {}, rejected: {} };
  for (const def of map) {
    const raw = decodeRawValue(def, data, baseAddress);
    if (raw === undefined) continue;
    if (!Number.isFinite(raw) || raw === NO_VALUE[def.type]) {
      out.rejected[def.key] = ["none", null];
      continue;
    }
    const v = Math.round((raw * def.scale + (def.offset ?? 0)) * 10000) / 10000 + 0; // no −0
    if (v < (def.min ?? -Infinity) || v > (def.max ?? Infinity)) out.rejected[def.key] = ["range", v];
    else out.values[def.key] = v;
  }
  return out;
}
