// Device profiles: their names, and which of their readings control depends on.
import type { RegisterDef } from "./modbus";

/**
 * An organisation's own profile is stored under "<name>@<organisation>", so
 * that it clashes neither with the shared library nor with somebody else's, and
 * nobody learns from a clash what others have. People are shown the name.
 */
export const ownModel = (name: string, orgId: number): string => `${name}@${orgId}`;
export const modelName = (model: string): string => model.replace(/@\d+$/, "");

/** What automatic control decides by (api/ems/decide.ts). */
const CONTROL_READINGS = ["socPercent", "batteryPowerKw", "activePowerKw"];

/** Which of them a changed register map would read differently. */
export function changedReadings(before: RegisterDef[], after: RegisterDef[]): string[] {
  const read = (map: RegisterDef[], key: string): string => {
    const d = map.find((x) => x.key === key);
    return d
      ? JSON.stringify([d.address, d.functionCode, d.type, d.scale, d.offset ?? 0, d.wordSwap ?? false, d.addressStride?.firstUnit, d.addressStride?.stride])
      : "";
  };
  return CONTROL_READINGS.filter((key) => read(before, key) !== read(after, key));
}
