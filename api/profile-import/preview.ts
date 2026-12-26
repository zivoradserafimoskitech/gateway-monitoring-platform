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
import { decodeRawValue, buildBlocks, mapForUnit } from "../modbus";
import type { ModbusUnit } from "../lib/modbus-tcp";
import { isModbusException } from "../poller/backoff";
import type { RegisterDef } from "@contracts/modbus";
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

/**
 * Read + decode a set of register defs against a live device. READ-ONLY —
 * only FC3/FC4 reads are ever issued, regardless of the defs' fc.
 */
export async function readDeviceRegisters(meter: Meter, defs: RegisterDef[]): Promise<LiveReadResult> {
  // Only readable rows (FC3/FC4); write-only defs (fc 6/16) never hit the wire.
  const readable = defs.filter((d) => d.functionCode === 3 || d.functionCode === 4);
  if (readable.length === 0) return { ok: true, values: {} };

  const blocks = buildBlocks(mapForUnit(readable, meter));

  const values: Record<string, LiveValue> = {};
  const readAll = async (unit: ModbusUnit): Promise<void> => {
    for (const block of blocks) {
      let buffer: Buffer;
      try {
        buffer = await unit.read(block.functionCode, block.start, block.words);
      } catch (e) {
        if (!isModbusException(e)) throw e; // no answer: the rest would wait for nothing too
        const msg = e instanceof Error ? e.message : String(e);
        for (const d of block.defs) values[d.key] = { key: d.key, error: msg };
        continue;
      }
      for (const d of block.defs) {
        const raw = decodeRawValue(d, buffer, block.start);
        if (raw === undefined || !Number.isFinite(raw)) {
          values[d.key] = { key: d.key, error: "register not in response" };
          continue;
        }
        values[d.key] = { key: d.key, raw, value: Math.round((raw * d.scale + (d.offset ?? 0)) * 10000) / 10000 };
      }
    }
  };
  try {
    await withDevice(meter, readAll);
    return { ok: true, values };
  } catch (e) {
    return { ok: false, error: e instanceof Error ? e.message : String(e), values };
  }
}
