// Wave 5 / T2: live-read preview for profile import.
//
// Reads a device's CURRENT values for an arbitrary register map — the same
// connection, block planning and decoder the poller uses, read-only FC3/FC4.
// Kept as a standalone helper because the bench-verification workflow polls
// keys exactly the same way.
//
// Works for devices with a network address and for those behind a C30. A G30
// reads its bus by itself and takes no requests; its devices get an error.
import { withDevice } from "../control/device-link";
import { compiled } from "../ingest/derived";
import { decodeRawValue, buildBlocks, mapForUnit, NO_VALUE, type Block } from "../modbus";
import type { ModbusUnit } from "../lib/modbus-tcp";
import { isModbusException } from "../poller/backoff";
import type { RegisterDef } from "@contracts/modbus";
import type { DerivedDef } from "@contracts/profiles";
import type { Meter } from "@db/schema";

export interface LiveValue {
  key: string;
  raw?: number;
  value?: number; // scaled: raw × scale + offset
  error?: string;
}

export interface LiveReadResult {
  ok: boolean;
  error?: string; // device-level failure (cannot be reached, no answer, …)
  values: Record<string, LiveValue>;
}

const wrong = (error: string) => ({ error });

/**
 * Read + decode a set of register defs against a live device, and work out what
 * follows from them, all in the sign of the device. READ-ONLY — only FC3/FC4
 * reads are ever issued, regardless of the defs' fc.
 */
export async function readDeviceRegisters(meter: Meter, defs: RegisterDef[], derived: DerivedDef[] = []): Promise<LiveReadResult> {
  // Only readable rows (FC3/FC4); write-only defs (fc 6/16) never hit the wire.
  const readable = defs.filter((d) => d.functionCode === 3 || d.functionCode === 4);
  const values: Record<string, LiveValue> = {};
  for (const { key, noAddress } of readable) if (noAddress) values[key] = { key, ...wrong("its address is not known") };

  const blocks = buildBlocks(mapForUnit(readable, meter));
  let error: string | undefined;
  try {
    if (blocks.length > 0) await withDevice(meter, (unit) => readBlocks(unit, blocks, values));
  } catch (e) {
    error = e instanceof Error ? e.message : String(e);
  }
  workOut(meter.model, derived, values);
  return { ok: error === undefined, ...(error === undefined ? {} : { error }), values };
}

async function readBlocks(unit: ModbusUnit, blocks: Block[], values: Record<string, LiveValue>): Promise<void> {
  for (const block of blocks) {
    let buffer: Buffer;
    try {
      buffer = await unit.read(block.functionCode, block.start, block.words);
    } catch (e) {
      if (!isModbusException(e)) throw e; // no answer: the rest would wait for nothing too
      const error = e instanceof Error ? e.message : String(e);
      for (const { key } of block.defs) values[key] = { key, error };
      continue;
    }
    for (const d of block.defs) {
      const { key } = d;
      const raw = decodeRawValue(d, buffer, block.start);
      if (raw === undefined) values[key] = { key, ...wrong("register not in response") };
      else if (!Number.isFinite(raw) || raw === NO_VALUE[d.type]) values[key] = { key, ...(Number.isFinite(raw) ? { raw } : {}), ...wrong("the device says that it has no value") };
      else values[key] = { key, raw, value: Math.round((raw * d.scale + (d.offset ?? 0)) * 10000) / 10000 };
    }
  }
}

function workOut(model: string, derived: DerivedDef[], values: Record<string, LiveValue>): void {
  for (const { key, inputs, of } of compiled(model, derived, null)) {
    const given = Object.fromEntries(inputs.flatMap((input) => (values[input]?.value === undefined ? [] : [[input, values[input].value]])));
    const missing = inputs.find((input) => !(input in given));
    const value = missing === undefined ? Math.round(of(given) * 10000) / 10000 : NaN;
    if (Number.isFinite(value)) values[key] = { key, value };
    else values[key] = { key, ...wrong(missing === undefined ? "the formula has no result with these values" : `it needs ${missing}, which could not be read`) };
  }
}
