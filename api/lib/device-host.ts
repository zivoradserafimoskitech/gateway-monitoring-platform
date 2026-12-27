// Where a device that is reached over the network may be.
//
// Its address is typed in by a customer's engineer, and the platform connects
// to it from its own place in the network. So an address that leads back there
// is refused: the machine itself, the metadata service of the cloud it runs
// in, and with MODBUS_TCP_DENY=own the network it shares with its databases and
// its broker. Local networks are allowed otherwise: that is where devices are.
import dns from "node:dns/promises";
import net from "node:net";
import os from "node:os";
import { and, eq, inArray } from "drizzle-orm";
import { meters } from "@db/schema";
import { getDb } from "../queries/connection";

/** The platform does not connect there. */
export class DeviceHostError extends Error {}

const NOT_A_DEVICE = [
  "0.0.0.0/8", // this machine
  "127.0.0.0/8",
  "::/127",
  "169.254.0.0/16", // link-local: cloud metadata
  "fe80::/10",
  "100.100.100.200", // metadata elsewhere
  "168.63.129.16",
  "fd00:ec2::254",
  "224.0.0.0/3", // multicast and reserved
  "ff00::/8",
];

const list = (value: string | undefined): string[] => (value ?? "").split(",").map((s) => s.trim()).filter(Boolean);

const ownNetworks = (): string[] =>
  Object.values(os.networkInterfaces()).flatMap((addresses) => (addresses ?? []).flatMap((a) => (a.cidr && !a.internal ? [a.cidr] : [])));

function networks(setting: string, values: string[]): (ip: string) => boolean {
  const blocks = new net.BlockList();
  for (const value of values) {
    const [address, prefix, ...rest] = value.split("/");
    const family = net.isIP(address);
    const bits = family === 6 ? 128 : 32;
    const length = prefix === undefined ? bits : Number(prefix);
    if (!family || rest.length > 0 || !Number.isInteger(length) || length < 0 || length > bits) {
      throw new Error(`${setting}: "${value}" is not a network (for example 10.0.0.0/8)`);
    }
    blocks.addSubnet(address, length, family === 6 ? "ipv6" : "ipv4");
  }
  return (ip) => blocks.check(ip, net.isIPv6(ip) ? "ipv6" : "ipv4");
}

/** Throws when a setting cannot be understood; at start that ends the process. */
export function deviceNetworks(): (ip: string) => boolean {
  const denied = networks("MODBUS_TCP_DENY", [
    ...NOT_A_DEVICE,
    ...list(process.env.MODBUS_TCP_DENY).flatMap((v) => (v === "own" ? ownNetworks() : [v])),
  ]);
  // Simulated devices run next to the application.
  const nearby = process.env.NODE_ENV === "production" ? [] : ["127.0.0.0/8"];
  const allowed = networks("MODBUS_TCP_ALLOW", [...nearby, ...list(process.env.MODBUS_TCP_ALLOW)]);
  return (ip) => allowed(ip) || !denied(ip);
}

/**
 * The IP address to connect to. Asked for every connection, and the connection
 * then goes to this very address: a name can be pointed somewhere else after
 * the device has been registered.
 */
export async function deviceAddress(host: string): Promise<string> {
  const found = net.isIP(host) ? [host] : (await dns.lookup(host, { all: true, order: "ipv4first" })).map((a) => a.address);
  const address = found.find(deviceNetworks());
  if (address === undefined) {
    throw new DeviceHostError(`${host} cannot be the address of a device: it leads to the platform's own machine or network`);
  }
  return address;
}

/** Whose devices are registered at this port of a host, by any of these names. */
export async function devicesAt(hosts: string[], port: number): Promise<Array<{ id: number; orgId: number | null; unitId: number }>> {
  const rows = await getDb()
    .select({ id: meters.id, orgId: meters.orgId, unitId: meters.unitId })
    .from(meters)
    .where(and(inArray(meters.host, hosts), eq(meters.port, port)));
  return rows.map((r) => ({ ...r, unitId: r.unitId ?? 1 }));
}

/**
 * The same for a registered device. A name that leads to a device which another
 * organisation has registered by its IP address would be a way into theirs.
 */
export async function connectAddress(host: string, port: number): Promise<string> {
  const address = await deviceAddress(host);
  if (address !== host) {
    const owners = new Set((await devicesAt([host, address], port)).map((d) => d.orgId));
    if (owners.size > 1) throw new DeviceHostError(`${host} leads to the device of another organization`);
  }
  return address;
}
