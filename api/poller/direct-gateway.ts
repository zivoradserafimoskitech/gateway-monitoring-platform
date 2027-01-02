// Devices reached over the network have no gateway. They hang off a row of
// their own kind, one per organisation, so that every device has a gateway and
// everything that goes through it (lists, ownership, alarms) holds for them
// too. The one row they all shared belonged to nobody, so no tenant could add
// a device to it.
import { eq, max } from "drizzle-orm";
import { alarms, commands, gateways, meters } from "@db/schema";
import type { Meter } from "@db/schema";
import { DIRECT_UID } from "@contracts/topics";
import { getDb } from "../queries/connection";
import { isDuplicateKey } from "../queries/errors";

export async function directGateway(orgId: number | null): Promise<number> {
  // The devices of nobody stay on the row there was before (migration 0046).
  const uid = orgId === null ? DIRECT_UID : `${DIRECT_UID}-${orgId}`;
  const find = async () => (await getDb().select({ id: gateways.id }).from(gateways).where(eq(gateways.uid, uid)).limit(1))[0]?.id;
  const existing = await find();
  if (existing !== undefined) return existing;
  try {
    const [{ id }] = await getDb()
      .insert(gateways)
      .values({ uid, name: "Direct Modbus TCP (poller)", model: "TCP", transport: "tcp", topicPrefix: "-", status: "online", orgId })
      .$returningId();
    return id;
  } catch (err) {
    if (!isDuplicateKey(err)) throw err;
    return (await find())!; // somebody else was adding their first one as well
  }
}

export type Place = Pick<Meter, "gatewayId" | "modbusAddress">;

/** Puts a device where the directly reached ones of this organisation are. Its
 *  real address is the unit ID: `modbusAddress` only has to be one that no
 *  other device there has. Somebody who adds another one at the same moment
 *  may get it first; then it is the next one's turn. */
export async function atDirectPlace<T>(orgId: number | null, put: (place: Place) => Promise<T>): Promise<T> {
  const gatewayId = await directGateway(orgId);
  for (let tries = 1; ; tries++) {
    const [{ last }] = await getDb().select({ last: max(meters.modbusAddress) }).from(meters).where(eq(meters.gatewayId, gatewayId));
    try {
      return await put({ gatewayId, modbusAddress: (last ?? 0) + 1 });
    } catch (err) {
      if (tries === 20 || !isDuplicateKey(err)) throw err;
    }
  }
}

/** Give a directly polled device to an organisation. Its history goes with it:
 *  an open alarm is recognised by its gateway as well. */
export async function moveToOrg(meter: Meter, orgId: number): Promise<void> {
  const db = getDb();
  const gatewayId = await atDirectPlace(orgId, async (place) => {
    await db.update(meters).set({ orgId, ...place }).where(eq(meters.id, meter.id));
    return place.gatewayId;
  });
  await db.update(alarms).set({ gatewayId }).where(eq(alarms.meterId, meter.id));
  await db.update(commands).set({ gatewayId, orgId }).where(eq(commands.meterId, meter.id));
}
