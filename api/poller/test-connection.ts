// v7/C4: does the device answer? Reads the first block of registers of its
// profile, for a device that has not been registered yet.
import { NoLinkError, withDevice, type DeviceLink } from "../control/device-link";
import { buildBlocks, decodeRegisters, mapForUnit } from "../modbus";
import { getRegisterMaps } from "../mqtt/handlers";

export interface TestConnectionResult {
  ok: boolean;
  ms: number;
  values?: Record<string, number>;
  error?: string;
}

/** Null when a device in this place cannot be asked: its gateway reads it by
 *  itself and only reports. */
export async function testDevice(model: string, link: DeviceLink): Promise<TestConnectionResult | null> {
  const map = (await getRegisterMaps()).get(model) ?? [];
  const [block] = buildBlocks(mapForUnit(map, link));
  if (!block) return { ok: false, ms: 0, error: "The profile has no register that can be read" };

  const started = Date.now();
  const result = (r: Omit<TestConnectionResult, "ms">): TestConnectionResult => ({ ...r, ms: Date.now() - started });
  try {
    const buffer = await withDevice(link, (unit) => unit.read(block.functionCode, block.start, block.words));
    const { values } = decodeRegisters(block.defs, buffer, block.start);
    if (Object.keys(values).length === 0) return result({ ok: false, error: "The device answers, but not with values that this profile expects" });
    return result({ ok: true, values });
  } catch (err) {
    if (err instanceof NoLinkError) return null;
    return result({ ok: false, error: err instanceof Error ? err.message : String(err) });
  }
}
