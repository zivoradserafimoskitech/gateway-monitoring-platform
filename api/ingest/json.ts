// What a gateway sends as JSON: the devices in a message, and what each of them
// says. docs/protocols.md has the format for whoever can choose one; the others
// are those that gateways are known to send.
import type { MetricKey } from "@contracts/modbus";
import type { Quantity } from "@contracts/profiles";
import type { Decoded } from "../telemetry/types";
import { timeFrom } from "./clock";

export interface DeviceReading {
  /** Modbus address on the bus of the gateway. */
  address: number;
  model?: string;
  /** When it was taken by the clock of the gateway, epoch ms. */
  at: number | null;
  /** Its values have the units and the signs of the platform. */
  ready: boolean;
  data: Record<string, unknown>;
}

type Obj = Record<string, unknown>;
const isObject = (v: unknown): v is Obj => typeof v === "object" && v !== null && !Array.isArray(v);

function timeIn(o: Obj): number | null {
  for (const key of ["ts", "timestamp", "time", "datetime"]) {
    const at = timeFrom(o[key]);
    if (at !== null) return at;
  }
  return null;
}

const addressIn = (o: Obj): unknown => o.address ?? o.addr ?? o.slave;

/**
 *  { v: 1, ts, devices: [{ address, model, ts, values: {…} }, …] }   ours
 *  { addr, model, data: {…} }     one device; data may be a list of samples
 *  [ {…}, {…} ]                   several of them
 *  { "1": {…}, "2": {…} }         by address
 */
export function readingsIn(message: unknown): DeviceReading[] {
  const readings: DeviceReading[] = [];
  const ready = isObject(message) && message.v === 1;
  const device = (o: unknown, inMessage: number | null, key?: string): void => {
    if (!isObject(o)) return;
    const given = key ?? addressIn(o) ?? o.id;
    const address = typeof given === "number" || (typeof given === "string" && given.trim() !== "") ? Number(given) : NaN;
    if (!Number.isInteger(address) || address < 0 || address > 247) return;
    const model = [o.model, o.sn, o.type].find((m) => typeof m === "string");
    const samples = o.values ?? o.data ?? o;
    for (const sample of Array.isArray(samples) ? samples : [samples]) {
      if (!isObject(sample)) continue;
      const data = [sample.values, sample.data].find(isObject) ?? sample;
      readings.push({ address, ...(model === undefined ? {} : { model }), at: timeIn(sample) ?? timeIn(o) ?? inMessage, ready, data });
    }
  };

  if (Array.isArray(message)) {
    for (const o of message) device(o, null);
  } else if (isObject(message)) {
    const at = timeIn(message);
    const list = [message.devices, message.data, message.values].find((v) => Array.isArray(v));
    if (addressIn(message) !== undefined) device(message, at);
    else if (list) for (const o of list) device(o, at);
    else for (const [key, o] of Object.entries(message)) if (/^\d{1,3}$/.test(key)) device(o, at, key);
  }
  return readings;
}

/** Names that gateways give to what a meter measures. */
const NAMES: Record<MetricKey, string[]> = {
  voltageL1: ["voltageL1", "U1", "u1", "V1", "v1", "Ua", "ua", "U", "voltage"],
  voltageL2: ["voltageL2", "U2", "u2", "V2", "v2", "Ub", "ub"],
  voltageL3: ["voltageL3", "U3", "u3", "V3", "v3", "Uc", "uc"],
  currentL1: ["currentL1", "I1", "i1", "Ia", "ia", "I", "current"],
  currentL2: ["currentL2", "I2", "i2", "Ib", "ib"],
  currentL3: ["currentL3", "I3", "i3", "Ic", "ic"],
  activePowerKw: ["activePowerKw", "P", "p", "Pt", "Psum", "activePower", "kW", "power"],
  reactivePowerKvar: ["reactivePowerKvar", "Q", "q", "Qt", "reactivePower", "kvar"],
  apparentPowerKva: ["apparentPowerKva", "S", "s", "St", "apparentPower", "kVA"],
  powerFactor: ["powerFactor", "PF", "pf", "PFt", "power_factor"],
  frequencyHz: ["frequencyHz", "F", "f", "Freq", "freq", "frequency", "Hz"],
  energyImportKwh: ["energyImportKwh", "Ep", "ep", "EpImp", "imp", "importEnergy", "kWh", "EPI"],
  energyExportKwh: ["energyExportKwh", "EpExp", "exp", "exportEnergy", "EPE"],
  demandKw: ["demandKw", "Dmd", "dmd", "demand"],
};

/** A number, also as text. A text with nothing in it is none, and no zero. */
function numberIn(v: unknown): number | null {
  if (typeof v === "boolean") return v ? 1 : 0;
  const n = typeof v === "string" && v.trim() !== "" ? Number(v) : v;
  return typeof n === "number" && Number.isFinite(n) ? n : null;
}

/** Values come in the unit of the platform, which the name of the metric ends
 *  with, unless the profile says that the device has another one. */
const perThousand = (key: string, unit: string | undefined): boolean =>
  (/^(W|var|VA)$/.test(unit ?? "") && /k(w|var|va)$/i.test(key)) || (unit === "Wh" && /kwh$/i.test(key));

export interface How {
  /** What the device may say, in the sign of the platform (api/ingest/fleet.ts). */
  quantities: Quantity[];
  /** The device counts battery power the other way round. */
  chargePositive: boolean;
}

/** What one device says, by the profile of its model. What a meter measures is
 *  taken by any of its usual names, everything else by the one in the profile. */
export function decodeJson({ data, ready }: Pick<DeviceReading, "data" | "ready">, { quantities, chargePositive }: How = { quantities: [], chargePositive: false }): Decoded {
  const out: Decoded = { values: {}, rejected: {} };
  const byKey = new Map(quantities.map((d) => [d.key, d]));
  for (const key of new Set([...Object.keys(NAMES), ...byKey.keys()])) {
    const given = (NAMES[key as MetricKey] ?? [key]).map((name) => data[name]).filter((v) => v !== undefined);
    if (given.length === 0) continue;
    const described = byKey.get(key);
    const number = given.map(numberIn).find((n) => n !== null);
    if (number === undefined) {
      // Under another name it may be anything.
      if (described) out.rejected[key] = ["none", null];
      continue;
    }
    const inUnit = !ready && perThousand(key, described?.unit) ? Math.round(number) / 1000 : number;
    const value = (!ready && chargePositive && key === "batteryPowerKw" ? -inUnit : inUnit) + 0; // no −0
    if (value < (described?.min ?? -Infinity) || value > (described?.max ?? Infinity)) out.rejected[key] = ["range", value];
    else out.values[key] = value;
  }
  return out;
}
