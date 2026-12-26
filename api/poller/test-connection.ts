// v7/C4: one-shot connection test used at registration time — reads the first
// block of the profile's register map and decodes it.
import { getRegisterMaps } from "../mqtt/handlers";
import { decodeRegisters, buildBlocks, mapForUnit } from "../modbus";
import { withModbus } from "../lib/modbus-tcp";

export interface TestConnectionResult {
  ok: boolean;
  ms: number;
  values?: Record<string, number>;
  error?: string;
}

export async function testTcpConnection(
  model: string,
  host: string,
  port: number,
  unitId: number,
): Promise<TestConnectionResult> {
  const started = Date.now();
  const maps = await getRegisterMaps();
  const map = maps.get(model);
  if (!map || map.length === 0) return { ok: false, ms: 0, error: `no register map for model '${model}'` };

  const [block] = buildBlocks(mapForUnit(map, { host, unitId, modbusAddress: unitId }));
  if (!block) return { ok: false, ms: 0, error: "profile has no readable register block" };

  try {
    const buffer = await withModbus({ host, port, unitId }, (unit) => unit.read(block.functionCode, block.start, block.words), {
      urgent: true,
    });
    const { values } = decodeRegisters(block.defs, buffer, block.start);
    if (Object.keys(values).length === 0) {
      return { ok: false, ms: Date.now() - started, error: "device answered but no values decoded" };
    }
    return { ok: true, ms: Date.now() - started, values };
  } catch (e) {
    return { ok: false, ms: Date.now() - started, error: e instanceof Error ? e.message : String(e) };
  }
}
