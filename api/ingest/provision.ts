// Whom a message is from. A gateway or a device that is not known yet is added
// when it reports for the first time.
import { and, eq } from "drizzle-orm";
import { DEFAULT_METER_PHASES } from "@contracts/modbus";
import { modelName, ownModel } from "@contracts/profiles";
import { defaultTopicPrefix, defaultTransport, isGatewayUid, isReservedUid } from "@contracts/topics";
import { deviceRegistrations, gateways, meters } from "@db/schema";
import type { Gateway, Meter } from "@db/schema";
import { getDb } from "../queries/connection";
import { isDuplicateKey } from "../queries/errors";
import { fleet, fleetChanged, placeOf, remember, type Profile } from "./fleet";
import { parseDefaultOrgId, resolveProvisionTarget } from "./provision-org";

/** Said once, and not at every message. */
const said = new Set<string>();
function sayOnce(text: string): void {
  if (said.has(text) || said.size > 10_000) return;
  said.add(text);
  console.warn(text);
}

/** Several messages of one that is new: it is added once. */
const underWay = new Map<string, Promise<unknown>>();
function once<T>(key: string, add: () => Promise<T>): Promise<T> {
  const running = underWay.get(key) as Promise<T> | undefined;
  if (running) return running;
  const adding = add().finally(() => underWay.delete(key));
  underWay.set(key, adding);
  return adding;
}

/** The gateway with this UID; null when it is none of ours. */
export async function gatewayFor(uid: string, topic: string): Promise<Gateway | null> {
  const known = (await fleet()).gateways.get(uid);
  if (known) return known;
  if (isReservedUid(uid)) return null;
  if (!isGatewayUid(uid)) {
    sayOnce(`[mqtt] "${uid}" cannot be the UID of a gateway: what comes on ${topic} is ignored`);
    return null;
  }
  if ((process.env.MQTT_AUTO_PROVISION || "1") !== "1") {
    sayOnce(`[mqtt] gateway ${uid} is not registered, and MQTT_AUTO_PROVISION is off: what it sends is ignored`);
    return null;
  }
  return once(`gateway ${uid}`, () => addGateway(uid, topic));
}

/**
 * Whose it is, is decided before it is added: with no organization nobody would
 * see it. A registered UID says so; an installation with one organization can
 * name it; the others wait for the platform administrator.
 */
async function addGateway(uid: string, topic: string): Promise<Gateway> {
  const db = getDb();
  const read = async () => (await db.select().from(gateways).where(eq(gateways.uid, uid)).limit(1))[0];
  const model = topic.startsWith("d2g/") ? ("C30" as const) : ("G30" as const);
  const [registration] = await db.select().from(deviceRegistrations).where(eq(deviceRegistrations.uid, uid)).limit(1);
  const owner = resolveProvisionTarget(registration ?? null, parseDefaultOrgId(process.env.MQTT_DEFAULT_ORG_ID));
  try {
    await db.insert(gateways).values({
      uid,
      name: `${model} ${uid}`,
      model,
      transport: defaultTransport(model),
      topicPrefix: defaultTopicPrefix(model),
      status: "online",
      lastSeenAt: new Date(),
      orgId: owner.orgId,
      siteId: owner.siteId,
    });
    console.log(`[mqtt] added gateway ${model} ${uid}, organization ${owner.orgId ?? "none"} (${owner.source})`);
  } catch (err) {
    if (!isDuplicateKey(err)) throw err; // added elsewhere at this moment
  }
  const gateway = await read();
  remember({ gateway });
  if (registration && registration.gatewayId === null) {
    await db
      .update(deviceRegistrations)
      .set({ claimedAt: new Date(), gatewayId: gateway.id })
      .where(eq(deviceRegistrations.id, registration.id))
      .catch((err: unknown) => console.warn(`[mqtt] the registration of ${uid} still counts as open:`, err));
  }
  return gateway;
}

/** The device at this address behind a gateway; null when the gateway has been
 *  deleted. `model`: what the gateway calls it. */
export async function deviceFor(gateway: Gateway, address: number, model?: string): Promise<Meter | null> {
  const place = placeOf(gateway.id, address);
  return (await fleet()).placed.get(place) ?? once(`device ${place}`, () => addDevice(gateway, address, model));
}

/** The model with this name: the organization's own one before that of the
 *  library. */
const modelFor = (profiles: Map<string, Profile>, name: string, orgId: number | null): string | undefined =>
  [...(orgId === null ? [] : [ownModel(name, orgId)]), name].find((model) => {
    const profile = profiles.get(model);
    return profile !== undefined && (profile.orgId === null || profile.orgId === orgId);
  });

const USUAL_MODEL = "PEM3000";

async function addDevice({ id: gatewayId, uid }: Gateway, address: number, name?: string): Promise<Meter | null> {
  const db = getDb();
  const { profiles } = await fleet(); // not in the transaction: it may have to wait for a connection
  try {
    const there = await db.transaction(async (tx) => {
      // As it is now, and it stays so until the device is added: it may be
      // deleted at this moment, or given to an organization with all its devices.
      const [gateway] = await tx.select().from(gateways).where(eq(gateways.id, gatewayId)).limit(1).for("update");
      if (!gateway) return false;
      const known = name === undefined ? undefined : modelFor(profiles, name, gateway.orgId);
      if (name !== undefined && known === undefined) {
        sayOnce(`[mqtt] no profile "${name}", which gateway ${uid} gives for address ${address}: it is added as ${USUAL_MODEL}`);
      }
      const model = known ?? USUAL_MODEL;
      const profile = profiles.get(model);
      await tx.insert(meters).values({
        gatewayId,
        name: `${modelName(model)} #${address}`,
        model,
        deviceType: profile?.deviceType ?? "meter",
        brand: profile?.brand ?? null,
        phases: (DEFAULT_METER_PHASES as Record<string, "single" | "three">)[modelName(model)] ?? "three",
        modbusAddress: address,
        status: "online",
        lastSeenAt: new Date(),
        orgId: gateway.orgId,
        siteId: gateway.siteId,
      });
      return true;
    });
    if (!there) {
      fleetChanged();
      return null;
    }
  } catch (err) {
    if (!isDuplicateKey(err)) throw err; // added elsewhere at this moment
  }
  const [device] = await db.select().from(meters).where(and(eq(meters.gatewayId, gatewayId), eq(meters.modbusAddress, address))).limit(1);
  if (!device) return null; // and deleted again
  remember({ device });
  return device;
}
