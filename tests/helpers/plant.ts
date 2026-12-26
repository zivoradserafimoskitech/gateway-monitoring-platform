// Rows for a small site: gateways, devices and their profiles. The code under
// test reads them from a real database (database.ts).
import { deviceProfiles, gateways, meters, sites } from "@db/schema";
import type { Gateway, InsertDeviceProfile, InsertMeter, Meter } from "@db/schema";
import { eq } from "drizzle-orm";
import type { getDb } from "../../api/queries/connection";

type Db = ReturnType<typeof getDb>;

let slot = 100;

export async function addSite(db: Db, timezone = "UTC", orgId = 1): Promise<number> {
  const [{ id }] = await db.insert(sites).values({ name: "Plant", timezone, orgId }).$returningId();
  return id;
}

export async function addGateway(db: Db, transport: "json" | "transparent" | "tcp", siteId?: number, orgId = 1): Promise<Gateway> {
  const model = { json: "G30", transparent: "C30", tcp: "TCP" }[transport];
  const [{ id }] = await db
    .insert(gateways)
    .values({ uid: `gw-${slot++}`, name: `${model} test`, model, transport, topicPrefix: "d2g", siteId, orgId })
    .$returningId();
  return (await db.select().from(gateways).where(eq(gateways.id, id)))[0];
}

export async function addProfile(db: Db, model: string, over: Partial<InsertDeviceProfile> = {}): Promise<void> {
  await db.insert(deviceProfiles).values({ model, label: model, registerMap: [], verificationStatus: "bench_verified", ...over });
}

export async function addMeter(db: Db, gateway: Gateway, model: string, over: Partial<InsertMeter> = {}): Promise<Meter> {
  const [{ id }] = await db
    .insert(meters)
    .values({ gatewayId: gateway.id, name: `${model} ${slot}`, model, modbusAddress: slot++, siteId: gateway.siteId, orgId: gateway.orgId, ...over })
    .$returningId();
  return loadMeter(db, id);
}

export async function loadMeter(db: Db, id: number): Promise<Meter> {
  return (await db.select().from(meters).where(eq(meters.id, id)))[0];
}
