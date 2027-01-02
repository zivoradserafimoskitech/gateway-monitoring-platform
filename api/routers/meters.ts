import { z } from "zod";
import net from "node:net";
import { TRPCError } from "@trpc/server";
import { and, eq, desc, inArray, sql } from "drizzle-orm";
import { alias } from "drizzle-orm/mysql-core";
import { authed, createRouter, engineer } from "../middleware";
import { getDb } from "../queries/connection";
import { isDuplicateKey } from "../queries/errors";
import { meters, gateways, sites } from "@db/schema";
import type { DeviceProfile, Meter } from "@db/schema";
import { DEFAULT_METER_PHASES } from "@contracts/modbus";
import { DEVICE_TYPES, LEAST_INTERVAL_SEC } from "@contracts/devices";
import type { DeviceType } from "@contracts/devices";
import { modelName } from "@contracts/profiles";
import { controllableForModel } from "../control/execute";
import { withDevicesAtRest } from "../control/stop";
import { limitChannel, powerChannel } from "../ems/power";
import { forgetState } from "../ems/state";
import { deviceAddress, DeviceHostError, devicesAt } from "../lib/device-host";
import { getTelemetryStore } from "../telemetry";
import { answeredAt, newestOf, seriesOf } from "../telemetry/measured";
import { METRIC_KEY_RE } from "../telemetry/types";
import { fleetChanged, profileOf } from "../ingest/fleet";
import { atDirectPlace, type Place } from "../poller/direct-gateway";
import { testDevice } from "../poller/test-connection";
import { profileFor, profileNamed } from "../profiles/access";
import { removeDevices } from "../orgs/removal";
import { assertOrgRead, assertOrgWrite, assertSiteOf, isSuper, meterOrg, orgForNew, orgWhere, type Caller } from "../lib/org-scope";

// v6/R7: two site joins — meter's own binding and the gateway's.
const gwSite = alias(sites, "gw_site");
const metersSite = alias(sites, "meters_site");

const HOST = z
  .string()
  .trim()
  .toLowerCase()
  .max(255)
  // v6/R5: IPv4 or DNS hostname — anything else is guaranteed to fail at
  // poll time, so reject it at registration.
  .regex(
    /^(([0-9]{1,3}\.){3}[0-9]{1,3}|([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}|[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)$/,
    "Host must be an IPv4 address or a valid DNS hostname",
  )
  .refine((host) => !/^[0-9.]+$/.test(host) || net.isIPv4(host), "Host must be an IPv4 address or a valid DNS hostname");

const phasesOf = (model: string) => (DEFAULT_METER_PHASES as Record<string, "single" | "three">)[modelName(model)] ?? "three";

/** What a device is, unless somebody says otherwise. The EMS goes by it. */
const kindOf = (profile: DeviceProfile) => ({ deviceType: profile.deviceType as DeviceType, brand: profile.brand });

interface NetAddress {
  host: string;
  port: number;
  unitId: number;
}

const sameAddress = (a: NetAddress, b: NetAddress): boolean => a.host === b.host && a.port === b.port && a.unitId === b.unitId;
const shown = (a: NetAddress): string => `${a.host}:${a.port}/${a.unitId}`;

const portTaken = () => new TRPCError({ code: "CONFLICT", message: "A device of another organization is at this address" });

/** The devices already registered at this address, under any name. */
async function neighbours({ host, port }: Omit<NetAddress, "unitId">): ReturnType<typeof devicesAt> {
  let address = host;
  try {
    address = await deviceAddress(host);
  } catch (err) {
    if (err instanceof DeviceHostError) throw new TRPCError({ code: "BAD_REQUEST", message: err.message });
    // A name that cannot be resolved now may be all the same later.
  }
  return devicesAt([host, address], port);
}

/**
 * One device cannot be in the platform twice, whoever registered it: two
 * pollers and two controllers would be talking to it. And the units behind one
 * address stand in one plant: whoever could add another one there could command
 * somebody else's battery. Only a platform administrator may share them out.
 */
async function assertAddressFree(user: Caller | null, orgId: number | null, at: NetAddress, except?: number): Promise<void> {
  const others = (await neighbours(at)).filter((d) => d.id !== except);
  if (others.some((d) => d.unitId === at.unitId)) {
    throw new TRPCError({ code: "CONFLICT", message: "A device with this address, port and unit already exists" });
  }
  if (!isSuper(user) && others.some((d) => d.orgId !== orgId)) throw portTaken();
}

/** A device can be a part of another one that stands on its own, like a string
 *  of a battery. */
async function assertPartOf(user: Caller | null, wholeId: number | null | undefined, orgId: number | null, self?: number): Promise<void> {
  if (wholeId == null) return;
  const db = getDb();
  const [whole] = await db.select().from(meters).where(eq(meters.id, wholeId)).limit(1);
  assertOrgWrite(user, whole?.orgId, "Device");
  const [part] = self === undefined ? [] : await db.select({ id: meters.id }).from(meters).where(eq(meters.partOfId, self)).limit(1);
  if (whole.orgId !== orgId || whole.id === self || whole.partOfId !== null || part) {
    throw new TRPCError({ code: "BAD_REQUEST", message: "A device can only be a part of another one that is not a part itself" });
  }
}

function assertInterval(seconds: number | undefined, onNetwork: boolean): void {
  if (onNetwork || seconds === undefined || seconds >= LEAST_INTERVAL_SEC.gateway) return;
  throw new TRPCError({ code: "BAD_REQUEST", message: `Behind a gateway a device can be read every ${LEAST_INTERVAL_SEC.gateway} seconds at most` });
}

/** Steps of a trend. From a quarter of an hour on, they are made of quarters. */
const STEPS_SEC = [10, 30, 60, 300, 900, 3600, 21_600, 86_400];

const addressTaken = () => new TRPCError({ code: "CONFLICT", message: "This gateway already has a device with that Modbus address" });

export const metersRouter = createRouter({
  list: authed.query(async ({ ctx }) => {
    const db = getDb();
    // v6/R7: effective site = meter's own binding first, else the gateway's.
    // v8/D2: non-superadmin sees only their org's devices.
    const rows = await db
      .select({ meter: meters, gatewayName: gateways.name, gatewayUid: gateways.uid, siteName: sql<string | null>`coalesce(${metersSite.name}, ${gwSite.name})` })
      .from(meters)
      .leftJoin(gateways, eq(meters.gatewayId, gateways.id))
      .leftJoin(gwSite, eq(gateways.siteId, gwSite.id))
      .leftJoin(metersSite, eq(meters.siteId, metersSite.id))
      .where(orgWhere(ctx.user, meters.orgId))
      .orderBy(desc(meters.createdAt), desc(meters.id));
    return rows.map((r) => ({
      ...r.meter,
      gatewayName: r.gatewayName,
      gatewayUid: r.gatewayUid,
      siteName: r.siteName,
    }));
  }),

  get: authed.input(z.object({ id: z.number() })).query(async ({ input, ctx }) => {
    const [row] = await getDb()
      .select({
        meter: meters,
        gatewayName: gateways.name,
        transport: gateways.transport,
        siteName: sql<string | null>`coalesce(${metersSite.name}, ${gwSite.name})`,
      })
      .from(meters)
      .leftJoin(gateways, eq(meters.gatewayId, gateways.id))
      .leftJoin(gwSite, eq(gateways.siteId, gwSite.id))
      .leftJoin(metersSite, eq(meters.siteId, metersSite.id))
      .where(eq(meters.id, input.id))
      .limit(1);
    assertOrgRead(ctx.user, row?.meter.orgId, "Device");
    const { meter, ...place } = row;
    return { ...meter, ...place };
  }),

  /** What this device can say, in the words of its profile. */
  quantities: authed.input(z.object({ meterId: z.number() })).query(async ({ input, ctx }) => {
    const [meter] = await getDb().select({ orgId: meters.orgId, model: meters.model }).from(meters).where(eq(meters.id, input.meterId)).limit(1);
    assertOrgRead(ctx.user, meter?.orgId, "Device");
    const profile = await profileOf(meter.model);
    return (profile?.quantities ?? [])
      .filter(({ key }) => !profile!.helpers.includes(key))
      .map(({ key, label, unit }) => ({ key, label, unit, ...(profile!.states[key] ? { states: profile!.states[key] } : {}) }));
  }),

  create: engineer
    .input(
      z.object({
        gatewayId: z.number().optional(), // omitted for direct-TCP devices
        siteId: z.number().optional().nullable(), // v6/R7: plant binding for direct-TCP devices
        partOfId: z.number().nullable().optional(),
        name: z.string().min(1).max(255),
        model: z.string().min(1).max(128),
        deviceType: z.enum(DEVICE_TYPES).optional(), // that of the profile
        brand: z.string().max(64).optional(),
        modbusAddress: z.number().int().min(1).max(247).default(1), // bus address (RTU)
        channel: z.number().int().min(1).max(2).default(1),
        host: HOST.optional(),
        port: z.number().int().min(1).max(65535).optional(),
        unitId: z.number().int().min(0).max(255).optional(),
        pollIntervalSec: z.number().int().min(LEAST_INTERVAL_SEC.network).max(3600).default(60),
      }),
    )
    .mutation(async ({ input, ctx }) => {
      const db = getDb();
      const { host, port = 502, unitId = 1 } = input;
      assertInterval(input.pollIntervalSec, host !== undefined);
      const add = async (orgId: number | null, place: Place, profile: DeviceProfile) => {
        const kind = kindOf(profile);
        const [{ id }] = await db
          .insert(meters)
          .values({
            ...place,
            orgId,
            siteId: input.siteId ?? null,
            partOfId: input.partOfId ?? null,
            name: input.name,
            model: input.model,
            deviceType: input.deviceType ?? kind.deviceType,
            brand: input.brand ?? kind.brand,
            phases: phasesOf(input.model),
            channel: input.channel,
            ...(host === undefined ? {} : { host, port, unitId }),
            pollIntervalSec: input.pollIntervalSec,
          })
          .$returningId();
        fleetChanged();
        return (await db.select().from(meters).where(eq(meters.id, id)).limit(1))[0];
      };

      // v8/D2: a device belongs to the organisation of its site when it is
      // reached over the network, and of its gateway otherwise.
      if (host !== undefined) {
        const orgId = await orgForNew(ctx.user, { siteId: input.siteId });
        await assertPartOf(ctx.user, input.partOfId, orgId);
        const profile = await profileFor(input.model, orgId);
        await assertAddressFree(ctx.user, orgId, { host, port, unitId });
        const device = await atDirectPlace(orgId, (place) => add(orgId, place, profile));
        try {
          // Somebody else may have added it at the same moment.
          await assertAddressFree(ctx.user, orgId, { host, port, unitId }, device.id);
        } catch (err) {
          await db.delete(meters).where(eq(meters.id, device.id));
          throw err;
        }
        return device;
      }

      const [gw] = input.gatewayId === undefined ? [] : await db.select().from(gateways).where(eq(gateways.id, input.gatewayId)).limit(1);
      if (input.gatewayId !== undefined) assertOrgWrite(ctx.user, gw?.orgId, "Gateway");
      if (!gw || gw.transport === "tcp") {
        throw new TRPCError({ code: "BAD_REQUEST", message: "Choose a gateway, or give the network address of the device" });
      }
      await assertSiteOf(ctx.user, input.siteId, gw.orgId);
      await assertPartOf(ctx.user, input.partOfId, gw.orgId);
      try {
        return await add(gw.orgId, { gatewayId: gw.id, modbusAddress: input.modbusAddress }, await profileFor(input.model, gw.orgId));
      } catch (err) {
        if (isDuplicateKey(err)) throw addressTaken();
        throw err;
      }
    }),

  // v7/C4: does the device answer, before it is saved (or moved)? A gateway
  // that reads its devices by itself cannot be asked for one of them: then all
  // that can be said is whether the gateway is there.
  testConnection: engineer
    .input(
      z.object({
        model: z.string().min(1).max(128),
        host: HOST.optional(),
        port: z.number().int().min(1).max(65535).default(502),
        unitId: z.number().int().min(0).max(255).default(1),
        gatewayId: z.number().optional(),
        modbusAddress: z.number().int().min(1).max(247).default(1),
      }),
    )
    .mutation(async ({ input, ctx }) => {
      const { model, host, port, unitId, gatewayId, modbusAddress } = input;
      await profileNamed(ctx.user, model);
      const link = { id: null, name: "The device", port, unitId, modbusAddress };
      if (host !== undefined) {
        if (!isSuper(ctx.user) && (await neighbours({ host, port })).some((d) => d.orgId !== ctx.user!.orgId)) throw portTaken();
        return { asked: "device" as const, ...(await testDevice(model, { ...link, host, gatewayId: 0 }))! };
      }
      const [gw] = gatewayId === undefined ? [] : await getDb().select().from(gateways).where(eq(gateways.id, gatewayId)).limit(1);
      if (gatewayId !== undefined) assertOrgWrite(ctx.user, gw?.orgId, "Gateway");
      if (!gw || gw.transport === "tcp") {
        throw new TRPCError({ code: "BAD_REQUEST", message: "Choose a gateway, or give the network address of the device" });
      }
      const result = await testDevice(model, { ...link, host: null, gatewayId: gw.id });
      return result ? { asked: "device" as const, ...result } : { asked: "gateway" as const, ok: gw.status === "online", ms: 0 };
    }),

  // After a new address or a new profile the platform no longer reaches the
  // registers it has written to, so the device is brought to rest before.
  update: engineer
    .input(
      z.object({
        id: z.number(),
        name: z.string().min(1).max(255).optional(),
        model: z.string().min(1).max(128).optional(),
        deviceType: z.enum(DEVICE_TYPES).optional(),
        brand: z.string().max(64).nullable().optional(),
        siteId: z.number().nullable().optional(), // v6/R7
        partOfId: z.number().nullable().optional(),
        modbusAddress: z.number().int().min(1).max(247).optional(),
        channel: z.number().int().min(1).max(2).optional(),
        host: HOST.optional(),
        port: z.number().int().min(1).max(65535).optional(),
        unitId: z.number().int().min(0).max(255).optional(),
        pollIntervalSec: z.number().int().min(LEAST_INTERVAL_SEC.network).max(3600).optional(),
        force: z.boolean().optional(),
      }),
    )
    .mutation(async ({ input, ctx }) => {
      const db = getDb();
      const { id, host, port, unitId, modbusAddress, model, force, ...patch } = input;
      const [meter] = await db.select().from(meters).where(eq(meters.id, id)).limit(1);
      assertOrgWrite(ctx.user, meter?.orgId, "Device");
      await assertSiteOf(ctx.user, patch.siteId, meter.orgId);
      await assertPartOf(ctx.user, patch.partOfId, meter.orgId, id);
      assertInterval(patch.pollIntervalSec, meter.host !== null);

      const next: Partial<Meter> = { ...patch };
      const anotherModel = model !== undefined && model !== meter.model;
      if (anotherModel) {
        const kind = kindOf(await profileFor(model, meter.orgId));
        next.model = model;
        next.phases = phasesOf(model);
        next.deviceType ??= kind.deviceType;
        if (next.brand === undefined) next.brand = kind.brand;
      }

      // How it is reached stays as it is: over the network, or through its
      // gateway. Only the address there may change.
      const now = { host: meter.host ?? "", port: meter.port ?? 502, unitId: meter.unitId ?? 1 };
      const at = { host: host ?? now.host, port: port ?? now.port, unitId: unitId ?? now.unitId };
      const onNetwork = meter.host !== null;
      const moved = onNetwork ? !sameAddress(at, now) : modbusAddress !== undefined && modbusAddress !== meter.modbusAddress;
      if (moved && onNetwork) {
        await assertAddressFree(ctx.user, meter.orgId, at, id);
        Object.assign(next, at);
      } else if (moved) next.modbusAddress = modbusAddress;
      const changed = Object.entries(next).filter(([, value]) => value !== undefined);

      const change = async (): Promise<void> => {
        const put = (values: Partial<Meter>) => db.update(meters).set(values).where(eq(meters.id, id));
        try {
          if (changed.length > 0) await put(Object.fromEntries(changed));
        } catch (err) {
          throw isDuplicateKey(err) ? addressTaken() : err;
        }
        if (moved && onNetwork) {
          try {
            await assertAddressFree(ctx.user, meter.orgId, at, id); // as when one is added
          } catch (err) {
            await put(Object.fromEntries(changed.map(([key]) => [key, meter[key as keyof Meter]])));
            throw err;
          }
        }
        if (anotherModel) {
          // What it cannot be told any more, the EMS has not to take back.
          const map = await controllableForModel(model);
          if (!powerChannel(map)) await forgetState(id, "power");
          if (!limitChannel(map)) await forgetState(id, "limit");
        }
        // What was read until now is not what the device there says.
        if (anotherModel || moved) await getTelemetryStore().forgetNewest([id]);
        fleetChanged();
      };
      if (moved || anotherModel) {
        ctx.audit.note = [
          anotherModel && `${modelName(meter.model)} → ${modelName(model)}`,
          moved && (onNetwork ? `${shown(now)} → ${shown(at)}` : `address ${meter.modbusAddress} → ${modbusAddress}`),
        ]
          .filter(Boolean)
          .join(", ");
        await withDevicesAtRest([meter], { userId: ctx.user?.id ?? null, force }, change);
      } else await change();
      return (await db.select().from(meters).where(eq(meters.id, id)).limit(1))[0];
    }),

  remove: engineer.input(z.object({ id: z.number(), force: z.boolean().optional() })).mutation(async ({ input, ctx }) => {
    const [meter] = await getDb().select().from(meters).where(eq(meters.id, input.id)).limit(1);
    assertOrgWrite(ctx.user, meter?.orgId, "Device");
    ctx.audit.note = `${meter.name} (${modelName(meter.model)})`;
    await removeDevices([meter], { userId: ctx.user?.id ?? null, force: input.force });
    return { ok: true };
  }),

  /** What these devices reported last. Those that are not there, or not of
   *  one's own organisation, are left out. */
  readings: authed.input(z.object({ meterIds: z.array(z.number()).max(500) })).query(async ({ input, ctx }) => {
    if (input.meterIds.length === 0) return [];
    const own = await getDb()
      .select({ id: meters.id })
      .from(meters)
      .where(and(inArray(meters.id, input.meterIds), orgWhere(ctx.user, meters.orgId)));
    const newest = await newestOf(own.map((m) => m.id));
    return own.map(({ id }) => {
      const device = newest.get(id) ?? { readings: {}, rejected: {} };
      const all = Object.entries(device.readings);
      return {
        meterId: id,
        /** When it last answered. */
        ts: newest.has(id) ? new Date(answeredAt(device)) : null,
        values: Object.fromEntries(all.map(([key, r]) => [key, r.value])),
        /** When each was taken, epoch ms. */
        times: Object.fromEntries(all.map(([key, r]) => [key, r.at])),
        /** What it could not say the last time. */
        rejected: device.rejected,
      };
    });
  }),

  /** The course of some metrics: averages, with the lowest and the highest. */
  series: authed
    .input(
      z
        .object({
          meterId: z.number(),
          keys: z.array(z.string().regex(METRIC_KEY_RE)).min(1).max(8),
          from: z.date(),
          to: z.date(),
          /** About how many steps. */
          steps: z.number().int().min(10).max(2000).default(300),
        })
        .refine((v) => v.from < v.to, "The end must be after the beginning"),
    )
    .query(async ({ input, ctx }) => {
      assertOrgRead(ctx.user, await meterOrg(input.meterId), "Device"); // v8/D2
      const wanted = (input.to.getTime() - input.from.getTime()) / 1000 / input.steps;
      const stepSec = STEPS_SEC.find((s) => s >= wanted) ?? STEPS_SEC.at(-1)!;
      const edge = (ms: number, round: (x: number) => number) => round(ms / 1000 / stepSec) * stepSec * 1000;
      const points = await seriesOf(input.meterId, input.keys, edge(input.from.getTime(), Math.floor), edge(input.to.getTime(), Math.ceil), stepSec);
      return { stepSec, points: points.map(({ start, ...p }) => ({ ts: new Date(start), ...p })) };
    }),
});
