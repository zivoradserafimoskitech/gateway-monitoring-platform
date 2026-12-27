// How to talk Modbus to a device: over the network when it has an address
// there, else through its gateway. One place, so that what can be read can
// also be verified and controlled, in the same way.
import { eq } from "drizzle-orm";
import { gateways } from "@db/schema";
import type { Meter } from "@db/schema";
import { withModbus, type ModbusUnit } from "../lib/modbus-tcp";
import { busAddress } from "../modbus";
import { withC30 } from "../mqtt/c30-bus";
import { getDb } from "../queries/connection";

/** There is no way to send this device a request. */
export class NoLinkError extends Error {}

/** Where a device is, registered (then it has an id) or not. */
export type DeviceLink = Pick<Meter, "name" | "host" | "port" | "unitId" | "gatewayId" | "modbusAddress"> & { id: number | null };

export async function withDevice<T>(
  meter: DeviceLink,
  fn: (unit: ModbusUnit) => Promise<T>,
  opts: { attempts?: number } = {},
): Promise<T> {
  const unitId = busAddress(meter);
  if (meter.host) return withModbus({ host: meter.host, port: meter.port ?? 502, unitId }, fn, { urgent: true, ...opts });
  const [gateway] = await getDb().select().from(gateways).where(eq(gateways.id, meter.gatewayId)).limit(1);
  if (!gateway) throw new NoLinkError(`gateway ${meter.gatewayId} not found`);
  if (gateway.transport !== "transparent") {
    throw new NoLinkError(
      `${meter.name} is behind a ${gateway.model} gateway, which reports measurements but takes no requests (a C30 or a direct Modbus TCP connection does)`,
    );
  }
  if (unitId < 1 || unitId > 247) throw new NoLinkError(`bus address ${unitId} is not a Modbus address (1–247)`);
  return withC30(gateway, meter, fn);
}
