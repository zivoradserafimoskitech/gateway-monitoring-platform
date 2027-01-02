// What has to be known to make sense of a message: the gateways, the devices
// behind them, and how each model is read. It is kept in memory and read again
// every half a minute, for what was changed on another replica.
//
// Devices do not change because a database is away, and what they measure can
// wait in files until it is back (api/telemetry/writer.ts).
import type { RegisterDef } from "@contracts/modbus";
import type { DerivedDef, Quantity, States } from "@contracts/profiles";
import { deviceProfiles, gateways, meters } from "@db/schema";
import type { DeviceProfile, Gateway, Meter } from "@db/schema";
import { Kept } from "../lib/kept";
import { inPlatformSign } from "../modbus";
import { getDb } from "../queries/connection";
import { parseJson } from "../queries/json";
import { compiled, type Derived } from "./derived";

const READ_AGAIN_MS = 30_000;

/** How the devices of a model are read. */
export interface Profile {
  model: string;
  /** Whose it is; null = everybody's. */
  orgId: number | null;
  deviceType: string;
  brand: string | null;
  /** With battery power counted as the platform counts it: + = discharge. */
  registers: RegisterDef[];
  /** What follows from them, in the same sign. */
  derived: Derived[];
  /** What the numbers of states mean. */
  states: States;
  /** All that a device of this model may say: registers and what follows. */
  quantities: Quantity[];
  /** Read only for the formulas, and not kept. */
  helpers: string[];
  /** The devices themselves count it the other way round. */
  chargePositive: boolean;
}

export interface Fleet {
  /** By UID. */
  gateways: Map<string, Gateway>;
  /** By id. */
  devices: Map<number, Meter>;
  /** By gateway and Modbus address, see `placeOf`. */
  placed: Map<string, Meter>;
  /** By model. */
  profiles: Map<string, Profile>;
}

export const placeOf = (gatewayId: number, address: number): string => `${gatewayId}:${address}`;

export function asProfile(p: DeviceProfile): Profile {
  const registers = inPlatformSign(parseJson<RegisterDef[]>(p.registerMap) ?? [], p.dischargePositive);
  const derived = compiled(p.model, parseJson<DerivedDef[]>(p.derived) ?? [], p.dischargePositive);
  return {
    model: p.model,
    orgId: p.orgId,
    deviceType: p.deviceType,
    brand: p.brand,
    registers,
    derived,
    states: parseJson<States>(p.states) ?? {},
    quantities: [...registers, ...derived],
    helpers: registers.filter((d) => d.helper).map((d) => d.key),
    chargePositive: p.dischargePositive === false,
  };
}

const addDevice = (to: Fleet, m: Meter): void => {
  to.devices.set(m.id, m);
  to.placed.set(placeOf(m.gatewayId, m.modbusAddress), m);
};
const addGateway = (to: Fleet, g: Gateway): void => void to.gateways.set(g.uid, g);

/** Added here while the tables were being read. */
let added: Array<(to: Fleet) => void> = [];

const known = new Kept<Fleet>("the list of gateways and devices", READ_AGAIN_MS, async () => {
  added = [];
  const db = getDb();
  const [gatewayRows, deviceRows, profileRows] = await Promise.all([
    db.select().from(gateways),
    db.select().from(meters),
    db.select().from(deviceProfiles),
  ]);
  const fleet: Fleet = { gateways: new Map(), devices: new Map(), placed: new Map(), profiles: new Map(profileRows.map((p) => [p.model, asProfile(p)])) };
  for (const g of gatewayRows) addGateway(fleet, g);
  for (const m of deviceRows) addDevice(fleet, m);
  for (const add of added) add(fleet);
  return fleet;
});

/** The fleet as it is known. Only before the first time it was read can this
 *  fail. */
export const fleet = async (): Promise<Fleet> => known.get();

/** After a change to gateways, devices or profiles on this replica: what
 *  arrives from now on is understood by what is stored now. */
export const fleetChanged = (): void => known.forget();

/** A new one, without reading everything again. */
export function remember(row: { gateway: Gateway } | { device: Meter }): void {
  const add = (to: Fleet) => ("gateway" in row ? addGateway(to, row.gateway) : addDevice(to, row.device));
  added.push(add);
  if (known.last) add(known.last);
}

export const profileOf = async (model: string): Promise<Profile | undefined> => (await fleet()).profiles.get(model);
