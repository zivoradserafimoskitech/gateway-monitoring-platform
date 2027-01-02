// What stands where, and what may be added up. A site has one meter at the grid
// connection: what it counts is what the site takes and gives. The other meters
// are behind it, and a device can be a part of another one, like a string of a
// battery or the meter of an inverter; whoever adds all of them up counts the
// same energy twice.
import { and, eq, inArray, sql, type SQL } from "drizzle-orm";
import { gateways, gridLimits, meters, sites } from "@db/schema";
import { asDeviceType, type DeviceType } from "@contracts/devices";
import { getDb } from "../queries/connection";

export interface PlacedDevice {
  id: number;
  name: string;
  model: string;
  deviceType: DeviceType;
  status: "online" | "offline";
  partOfId: number | null;
}

export interface Place {
  /** Devices without a site are taken together by their gateway. */
  site: { id: number; name: string; timezone: string } | null;
  /** Of the site, otherwise of the gateway. */
  name: string;
  /** The meter at the grid connection; null when nobody has said which. */
  grid: PlacedDevice | null;
  /** They are not parts of others. */
  inverters: PlacedDevice[];
  batteries: PlacedDevice[];
  /** Every device there, the ones above included. */
  devices: PlacedDevice[];
}

/** The devices of a site: a device is where it says itself, otherwise where its
 *  gateway is. */
export const atSite = (id: number): SQL => eq(sql`coalesce(${meters.siteId}, ${gateways.siteId})`, id);

/** Devices, and the gateways that stand with them. */
export interface Hardware {
  devices: number[];
  gateways: number[];
}

/** What an organisation has, or what of it is at one site, or one device with
 *  its gateway. null: everything there is. */
export async function hardwareOf({ orgId, siteId, meterId }: { orgId?: number; siteId?: number; meterId?: number }): Promise<Hardware | null> {
  if (orgId === undefined && siteId === undefined && meterId === undefined) return null;
  const db = getDb();
  const devices = await db
    .select({ id: meters.id, gatewayId: meters.gatewayId })
    .from(meters)
    .leftJoin(gateways, eq(gateways.id, meters.gatewayId))
    .where(
      and(
        orgId === undefined ? undefined : eq(sql`coalesce(${meters.orgId}, ${gateways.orgId})`, orgId),
        siteId === undefined ? undefined : atSite(siteId),
        meterId === undefined ? undefined : eq(meters.id, meterId),
      ),
    );
  const there =
    meterId !== undefined
      ? devices.map((d) => d.gatewayId)
      : (
          await db
            .select({ id: gateways.id })
            .from(gateways)
            .where(and(orgId === undefined ? undefined : eq(gateways.orgId, orgId), siteId === undefined ? undefined : eq(gateways.siteId, siteId)))
        ).map((g) => g.id);
  return { devices: devices.map((d) => d.id), gateways: there };
}

/** The places of the devices that `where` selects. */
export async function placesOf(where: SQL | undefined): Promise<Place[]> {
  const rows = await getDb()
    .select({
      id: meters.id,
      name: meters.name,
      model: meters.model,
      deviceType: meters.deviceType,
      status: meters.status,
      gatewayId: meters.gatewayId,
      partOfId: meters.partOfId,
      ownSite: meters.siteId,
      gatewaySite: gateways.siteId,
      gatewayName: gateways.name,
    })
    .from(meters)
    .leftJoin(gateways, eq(meters.gatewayId, gateways.id))
    .where(where)
    .orderBy(meters.name, meters.id);
  const siteIds = [...new Set(rows.flatMap((r) => r.ownSite ?? r.gatewaySite ?? []))];
  const there =
    siteIds.length === 0
      ? []
      : await getDb()
          .select({ id: sites.id, name: sites.name, timezone: sites.timezone, chosen: sites.gridMeterId, limited: gridLimits.pccMeterId })
          .from(sites)
          .leftJoin(gridLimits, eq(gridLimits.siteId, sites.id))
          .where(inArray(sites.id, siteIds));
  const known = new Map(there.map((s) => [s.id, s]));

  const places = new Map<string, { place: Place; chosen: number | null }>();
  for (const { gatewayId, ownSite, gatewaySite, gatewayName, ...row } of rows) {
    const site = known.get(ownSite ?? gatewaySite ?? 0);
    const key = site ? `site ${site.id}` : `gateway ${gatewayId}`;
    let at = places.get(key);
    if (!at) {
      const place: Place = {
        site: site ? { id: site.id, name: site.name, timezone: site.timezone } : null,
        name: site?.name ?? gatewayName ?? "",
        grid: null,
        inverters: [],
        batteries: [],
        devices: [],
      };
      places.set(key, (at = { place, chosen: site ? (site.chosen ?? site.limited) : null }));
    }
    const device: PlacedDevice = { ...row, deviceType: asDeviceType(row.deviceType) };
    at.place.devices.push(device);
    if (device.partOfId !== null) continue;
    if (device.deviceType === "inverter") at.place.inverters.push(device);
    if (device.deviceType === "bess") at.place.batteries.push(device);
  }
  for (const { place, chosen } of places.values()) {
    const candidates = place.devices.filter((d) => d.deviceType === "meter" && d.partOfId === null);
    place.grid = candidates.find((d) => d.id === chosen) ?? (candidates.length === 1 ? candidates[0] : null);
  }
  return [...places.values()].map((at) => at.place);
}
