import { z } from "zod";
import { TRPCError } from "@trpc/server";
import { eq, desc, and, ne, sql } from "drizzle-orm";
import { alias } from "drizzle-orm/mysql-core";
import { authed, createRouter, engineer } from "../middleware";
import { getDb } from "../queries/connection";
import { isDuplicateKey } from "../queries/errors";
import { meters, gateways, sites, deviceProfiles } from "@db/schema";
import { DEFAULT_METER_PHASES } from "@contracts/modbus";
import { DEVICE_TYPES, PRIMARY_POWER_KEY } from "@contracts/devices";
import type { DeviceType } from "@contracts/devices";
import { getTelemetryStore } from "../telemetry";
import { clearMeterCache } from "../mqtt/handlers";
import { atDirectPlace, type Place } from "../poller/direct-gateway";
import { testTcpConnection } from "../poller/test-connection";
import { removeDevices } from "../orgs/removal";
import { assertOrgRead, assertOrgWrite, assertSiteOf, meterOrg, orgForNew, orgWhere } from "../lib/org-scope";

// v6/R7: two site joins — meter's own binding and the gateway's.
const gwSite = alias(sites, "gw_site");
const metersSite = alias(sites, "meters_site");

const HOST = z
  .string()
  .trim()
  .max(255)
  // v6/R5: IPv4 or DNS hostname — anything else is guaranteed to fail at
  // poll time, so reject it at registration.
  .regex(
    /^(([0-9]{1,3}\.){3}[0-9]{1,3}|([a-zA-Z0-9]([a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?\.)+[a-zA-Z]{2,63}|[a-zA-Z0-9]([a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?)$/,
    "Host must be an IPv4 address or a valid DNS hostname",
  );

/** v6/R4: the model must match a device profile — otherwise the poller and
 *  MQTT decode silently fall back to the PEM3000 default map and persist wrong
 *  values with no error anywhere. */
async function assertProfile(model: string): Promise<void> {
  const [profile] = await getDb().select({ id: deviceProfiles.id }).from(deviceProfiles).where(eq(deviceProfiles.model, model)).limit(1);
  if (!profile) throw new TRPCError({ code: "BAD_REQUEST", message: `There is no device profile "${model}"` });
}

const phasesOf = (model: string) => (DEFAULT_METER_PHASES as Record<string, "single" | "three">)[model] ?? "three";

/** One device cannot be in the platform twice, whoever registered it: two
 *  pollers and two controllers would be talking to it. */
async function assertAddressFree(at: { host: string; port: number; unitId: number }, except?: number): Promise<void> {
  const [taken] = await getDb()
    .select({ id: meters.id })
    .from(meters)
    .where(
      and(eq(meters.host, at.host), eq(meters.port, at.port), eq(meters.unitId, at.unitId), except === undefined ? undefined : ne(meters.id, except)),
    )
    .limit(1);
  if (taken) throw new TRPCError({ code: "CONFLICT", message: "A device with this address, port and unit already exists" });
}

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

  create: engineer
    .input(
      z.object({
        gatewayId: z.number().optional(), // omitted for direct-TCP devices
        siteId: z.number().optional().nullable(), // v6/R7: plant binding for direct-TCP devices
        name: z.string().min(1).max(255),
        model: z.string().min(1).max(128),
        deviceType: z.enum(DEVICE_TYPES).default("meter"),
        brand: z.string().max(64).optional(),
        modbusAddress: z.number().int().min(1).max(247).default(1), // bus address (RTU)
        channel: z.number().int().min(1).max(2).default(1),
        host: HOST.optional(),
        port: z.number().int().min(1).max(65535).optional(),
        unitId: z.number().int().min(0).max(255).optional(),
        pollIntervalSec: z.number().int().min(5).max(3600).default(60),
      }),
    )
    .mutation(async ({ input, ctx }) => {
      const db = getDb();
      await assertProfile(input.model);
      const add = async (orgId: number | null, place: Place) => {
        const [{ id }] = await db
          .insert(meters)
          .values({
            ...place,
            orgId,
            siteId: input.siteId ?? null,
            name: input.name,
            model: input.model,
            deviceType: input.deviceType,
            brand: input.brand ?? null,
            phases: phasesOf(input.model),
            channel: input.channel,
            host: input.host ?? null,
            port: input.host ? (input.port ?? 502) : null,
            unitId: input.host ? (input.unitId ?? 1) : null,
            pollIntervalSec: input.pollIntervalSec,
          })
          .$returningId();
        return (await db.select().from(meters).where(eq(meters.id, id)).limit(1))[0];
      };

      // v8/D2: a device belongs to the organisation of its site when it is
      // reached over the network, and of its gateway otherwise.
      if (input.host) {
        const orgId = await orgForNew(ctx.user, { siteId: input.siteId });
        await assertAddressFree({ host: input.host, port: input.port ?? 502, unitId: input.unitId ?? 1 });
        return atDirectPlace(orgId, (place) => add(orgId, place));
      }

      const [gw] = input.gatewayId === undefined ? [] : await db.select().from(gateways).where(eq(gateways.id, input.gatewayId)).limit(1);
      if (input.gatewayId !== undefined) assertOrgWrite(ctx.user, gw?.orgId, "Gateway");
      if (!gw || gw.transport === "tcp") {
        throw new TRPCError({ code: "BAD_REQUEST", message: "Choose a gateway, or give the network address of the device" });
      }
      await assertSiteOf(ctx.user, input.siteId, gw.orgId);
      try {
        return await add(gw.orgId, { gatewayId: gw.id, modbusAddress: input.modbusAddress });
      } catch (err) {
        if (isDuplicateKey(err)) throw addressTaken();
        throw err;
      }
    }),

  // v7/C4: probe a device before saving it. TCP → real register read on a
  // throwaway socket. Bus → gateway liveness check (MQTT uplinks are async, a
  // synchronous read isn't possible before the device exists).
  testConnection: engineer
    .input(
      z.object({
        model: z.string().min(1).max(128),
        host: z.string().max(255).optional(),
        port: z.number().int().min(1).max(65535).optional(),
        unitId: z.number().int().min(0).max(255).optional(),
        gatewayId: z.number().optional(),
      }),
    )
    .mutation(async ({ input, ctx }) => {
      if (input.host) {
        return testTcpConnection(input.model, input.host, input.port ?? 502, input.unitId ?? 1);
      }
      if (input.gatewayId) {
        const [gw] = await getDb().select().from(gateways).where(eq(gateways.id, input.gatewayId)).limit(1);
        assertOrgWrite(ctx.user, gw?.orgId, "Gateway");
        const online = gw.status === "online";
        return {
          ok: online,
          ms: 0,
          error: online
            ? undefined
            : "Gateway is offline — bus devices can only be verified once the gateway publishes",
        };
      }
      return { ok: false, ms: 0, error: "host or gatewayId required" };
    }),

  update: engineer
    .input(
      z.object({
        id: z.number(),
        name: z.string().min(1).max(255).optional(),
        model: z.string().min(1).max(128).optional(),
        deviceType: z.enum(DEVICE_TYPES).optional(),
        brand: z.string().max(64).nullable().optional(),
        siteId: z.number().nullable().optional(), // v6/R7
        modbusAddress: z.number().int().min(1).max(247).optional(),
        channel: z.number().int().min(1).max(2).optional(),
        host: HOST.optional(),
        port: z.number().int().min(1).max(65535).optional(),
        unitId: z.number().int().min(0).max(255).optional(),
        pollIntervalSec: z.number().int().min(5).max(3600).optional(),
      }),
    )
    .mutation(async ({ input, ctx }) => {
      const db = getDb();
      const { id, host, port, unitId, ...patch } = input;
      const [meter] = await db.select().from(meters).where(eq(meters.id, id)).limit(1);
      assertOrgWrite(ctx.user, meter?.orgId, "Device");
      await assertSiteOf(ctx.user, patch.siteId, meter.orgId);
      if (patch.model) await assertProfile(patch.model);
      // How it is reached stays as it is: over the network, or through its
      // gateway. Only the address there may change.
      let at = {};
      if (meter.host !== null) {
        delete patch.modbusAddress;
        const next = { host: host ?? meter.host, port: port ?? meter.port ?? 502, unitId: unitId ?? meter.unitId ?? 1 };
        await assertAddressFree(next, id);
        at = next;
      }
      try {
        await db
          .update(meters)
          .set({ ...patch, ...at, ...(patch.model ? { phases: phasesOf(patch.model) } : {}) })
          .where(eq(meters.id, id));
      } catch (err) {
        if (isDuplicateKey(err)) throw addressTaken();
        throw err;
      }
      clearMeterCache();
      return (await db.select().from(meters).where(eq(meters.id, id)).limit(1))[0];
    }),

  remove: engineer.input(z.object({ id: z.number(), force: z.boolean().optional() })).mutation(async ({ input, ctx }) => {
    const [meter] = await getDb().select().from(meters).where(eq(meters.id, input.id)).limit(1);
    assertOrgWrite(ctx.user, meter?.orgId, "Device");
    ctx.audit.note = `${meter.name} (${meter.model})`;
    await removeDevices([meter], { userId: ctx.user?.id ?? null, force: input.force });
    return { ok: true };
  }),

  latest: authed.input(z.object({ meterId: z.number() })).query(async ({ input, ctx }) => {
    assertOrgRead(ctx.user, await meterOrg(input.meterId), "Device"); // v8/D2
    const row = await getTelemetryStore().latest(input.meterId);
    if (!row) return null;
    // Shape-compatible with the old telemetry table row the frontend expects,
    // plus the full open values map for device-specific rendering.
    return {
      meterId: row.meterId,
      ts: row.ts,
      values: row.values,
      voltageL1: row.values.voltageL1 ?? null,
      voltageL2: row.values.voltageL2 ?? null,
      voltageL3: row.values.voltageL3 ?? null,
      currentL1: row.values.currentL1 ?? null,
      currentL2: row.values.currentL2 ?? null,
      currentL3: row.values.currentL3 ?? null,
      activePowerKw: row.values.activePowerKw ?? null,
      reactivePowerKvar: row.values.reactivePowerKvar ?? null,
      apparentPowerKva: row.values.apparentPowerKva ?? null,
      powerFactor: row.values.powerFactor ?? null,
      frequencyHz: row.values.frequencyHz ?? null,
      energyImportKwh: row.values.energyImportKwh ?? null,
      energyExportKwh: row.values.energyExportKwh ?? null,
      demandKw: row.values.demandKw ?? null,
    };
  }),

  history: authed
    .input(
      z.object({
        meterId: z.number(),
        from: z.date(),
        to: z.date(),
        buckets: z.number().int().min(10).max(500).default(120),
      }),
    )
    .query(async ({ input, ctx }) => {
      assertOrgRead(ctx.user, await meterOrg(input.meterId), "Device"); // v8/D2
      const spanSec = Math.max(60, Math.floor((input.to.getTime() - input.from.getTime()) / 1000));
      const bucketSec = Math.max(10, Math.floor(spanSec / input.buckets));
      // #20: chart series follows the device's PRIMARY_POWER_KEY contract
      // (BESS → batteryPowerKw), not a hardcoded activePowerKw.
      const db = getDb();
      const m = await db
        .select({ deviceType: meters.deviceType })
        .from(meters)
        .where(eq(meters.id, input.meterId))
        .limit(1);
      const dt = (m[0]?.deviceType ?? "meter") as DeviceType;
      const powerKey = PRIMARY_POWER_KEY[dt] ?? "activePowerKw";
      return getTelemetryStore().history(input.meterId, input.from, input.to, bucketSec, powerKey);
    }),
});
