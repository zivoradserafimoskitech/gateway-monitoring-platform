// v8/D1: EMS tRPC — operator-guarded settings for schedules, peak shaving,
// connection limits, tariffs and battery economics; anybody signed in can see
// what the controller is doing and has sent (commands with userId null).
// Mutation audit rows come free via the RBAC middleware.
import { z } from "zod";
import { and, asc, desc, eq, inArray, isNull } from "drizzle-orm";
import { TRPCError } from "@trpc/server";
import { createRouter, authed, operator } from "../middleware";
import { getDb } from "../queries/connection";
import {
  batteryCapacityEstimates,
  batteryEconomics,
  batteryHealth,
  commands,
  curtailmentAssets,
  deviceProfiles,
  emsDeviceState,
  emsPeakShaving,
  emsPlans,
  emsSchedules,
  gridLimits,
  meters,
  sites,
  tariffPeriods,
  tariffPrices,
  tariffs,
} from "@db/schema";
import { assertOrgRead, assertOrgWrite, meterOrg, orgWhere, siteOrg, stampOrg } from "../lib/org-scope";
import type { ControllableMap } from "../control/encode";
import { optimizeBattery } from "../ems/optimizer";
import { limitChannel, powerChannel } from "../ems/power";
import { importPrices, MAX_PRICES } from "../ems/prices";
import type { User } from "@db/schema";

/**
 * The organisation a setting belongs to: the one that owns every device and
 * site it refers to. A setting makes one device follow the readings of
 * another, so the caller must be allowed all of them — on a change as much as
 * on creation.
 */
async function ownerOf(user: User | null, refs: { meterIds?: number[]; siteId?: number | null }): Promise<number | null> {
  const owners = new Set<number | null>();
  for (const id of new Set(refs.meterIds ?? [])) {
    const org = await meterOrg(id);
    assertOrgWrite(user, org, `Device ${id}`);
    owners.add(org ?? null);
  }
  if (refs.siteId != null) {
    const org = await siteOrg(refs.siteId);
    assertOrgWrite(user, org, "Site");
    owners.add(org ?? null);
  }
  if (owners.size > 1) {
    throw new TRPCError({ code: "BAD_REQUEST", message: "The devices and the site of a setting must belong to the same organization" });
  }
  return [...owners][0] ?? null;
}

/** v8/D2: schedule/config rows carry org_id — mutation guard (404/403). */
async function assertRowOrg(user: User | null, table: "schedules" | "peak", id: number): Promise<void> {
  const db = getDb();
  const rows =
    table === "schedules"
      ? await db.select({ orgId: emsSchedules.orgId }).from(emsSchedules).where(eq(emsSchedules.id, id)).limit(1)
      : await db.select({ orgId: emsPeakShaving.orgId }).from(emsPeakShaving).where(eq(emsPeakShaving.id, id)).limit(1);
  if (!rows[0]) throw new TRPCError({ code: "NOT_FOUND", message: `${table === "schedules" ? "Schedule" : "Config"} ${id} not found` });
  assertOrgWrite(user, rows[0].orgId, "Row");
}

const minutes = z.number().int().min(0).max(1440);
/** Per kWh, in any currency; market prices are negative at times. */
const price = z.number().finite().min(-10_000).max(10_000);

const scheduleInput = z.object({
  meterId: z.number(),
  name: z.string().min(1).max(255),
  dayOfWeekMask: z.number().int().min(1).max(127),
  startMin: minutes,
  endMin: minutes,
  mode: z.enum(["charge", "discharge", "idle"]),
  targetKw: z.number().finite().min(0).nullable().optional(),
  targetSoc: z.number().finite().min(0).max(100).nullable().optional(),
  enabled: z.boolean().optional(),
});

const peakInput = z.object({
  siteId: z.number().nullable().optional(),
  sourceMeterId: z.number(),
  bessMeterId: z.number(),
  thresholdKw: z.number().finite().min(0),
  hysteresisKw: z.number().finite().min(0).optional(),
  maxDischargeKw: z.number().finite().positive(),
  minSoc: z.number().finite().min(0).max(100).nullable().optional(),
  // Does the source meter's reading fall when the battery discharges? Yes for
  // the meter at the grid connection, no for one that sees a load only.
  sourceIncludesBess: z.boolean().optional(),
  enabled: z.boolean().optional(),
});

// §9.2: a connection limit is a positive magnitude in both directions —
// "export at most 100 kW" — so the sign convention never reaches the operator.
const gridLimitInput = z.object({
  siteId: z.number(),
  pccMeterId: z.number(),
  maxImportKw: z.number().finite().min(0).nullable().optional(),
  maxExportKw: z.number().finite().min(0).nullable().optional(),
  deadbandKw: z.number().finite().min(0).optional(),
  // A zero step would freeze the controller at whatever it currently holds.
  maxStepKw: z.number().finite().positive().optional(),
  enabled: z.boolean().optional(),
});

const assetInput = z.object({
  siteId: z.number(),
  meterId: z.number(),
  priority: z.number().int().min(0).max(10_000).optional(),
  ratedKw: z.number().finite().positive(),
  enabled: z.boolean().optional(),
});

export const emsRouter = createRouter({
  schedules: createRouter({
    list: authed.input(z.object({ meterId: z.number().optional() })).query(async ({ input, ctx }) => {
      const db = getDb();
      const conds = [orgWhere(ctx.user, emsSchedules.orgId), input.meterId != null ? eq(emsSchedules.meterId, input.meterId) : undefined].filter(
        (c) => c !== undefined,
      );
      return db
        .select()
        .from(emsSchedules)
        .where(conds.length ? and(...conds) : undefined)
        .orderBy(emsSchedules.id);
    }),

    create: operator.input(scheduleInput).mutation(async ({ input, ctx }) => {
      const orgId = await ownerOf(ctx.user, { meterIds: [input.meterId] });
      const res = await getDb().insert(emsSchedules).values({ ...input, createdBy: ctx.user?.id ?? null, orgId }).$returningId();
      return { id: res[0].id };
    }),

    update: operator
      .input(z.object({ id: z.number(), patch: scheduleInput.partial().omit({ meterId: true }) }))
      .mutation(async ({ input, ctx }) => {
        await assertRowOrg(ctx.user, "schedules", input.id);
        const db = getDb();
        const res = await db.update(emsSchedules).set(input.patch).where(eq(emsSchedules.id, input.id));
        if ((res[0] as { affectedRows?: number }).affectedRows === 0) {
          throw new TRPCError({ code: "NOT_FOUND", message: `Schedule ${input.id} not found` });
        }
        return { ok: true };
      }),

    remove: operator.input(z.object({ id: z.number() })).mutation(async ({ input, ctx }) => {
      await assertRowOrg(ctx.user, "schedules", input.id);
      const db = getDb();
      await db.delete(emsSchedules).where(eq(emsSchedules.id, input.id));
      return { ok: true };
    }),
  }),

  peakShaving: createRouter({
    list: authed
      .input(z.object({ bessMeterId: z.number().optional() }))
      .query(async ({ input, ctx }) => {
        const db = getDb();
        const conds = [orgWhere(ctx.user, emsPeakShaving.orgId), input.bessMeterId != null ? eq(emsPeakShaving.bessMeterId, input.bessMeterId) : undefined].filter(
          (c) => c !== undefined,
        );
        return db
          .select()
          .from(emsPeakShaving)
          .where(conds.length ? and(...conds) : undefined)
          .orderBy(emsPeakShaving.id);
      }),

    create: operator.input(peakInput).mutation(async ({ input, ctx }) => {
      const orgId = await ownerOf(ctx.user, { meterIds: [input.sourceMeterId, input.bessMeterId], siteId: input.siteId });
      const res = await getDb().insert(emsPeakShaving).values({ ...input, orgId }).$returningId();
      return { id: res[0].id };
    }),

    update: operator
      .input(z.object({ id: z.number(), patch: peakInput.partial() }))
      .mutation(async ({ input, ctx }) => {
        await assertRowOrg(ctx.user, "peak", input.id);
        const db = getDb();
        const [row] = await db.select().from(emsPeakShaving).where(eq(emsPeakShaving.id, input.id)).limit(1);
        if (!row) throw new TRPCError({ code: "NOT_FOUND", message: `Peak-shaving config ${input.id} not found` });
        const { sourceMeterId, bessMeterId, siteId } = { ...row, ...input.patch };
        const moved = input.patch.sourceMeterId !== undefined || input.patch.bessMeterId !== undefined || input.patch.siteId !== undefined;
        const orgId = moved ? await ownerOf(ctx.user, { meterIds: [sourceMeterId, bessMeterId], siteId }) : row.orgId;
        await db.update(emsPeakShaving).set({ ...input.patch, orgId }).where(eq(emsPeakShaving.id, input.id));
        return { ok: true };
      }),

    remove: operator.input(z.object({ id: z.number() })).mutation(async ({ input, ctx }) => {
      await assertRowOrg(ctx.user, "peak", input.id);
      const db = getDb();
      await db.delete(emsPeakShaving).where(eq(emsPeakShaving.id, input.id));
      return { ok: true };
    }),
  }),

  // §9.2: the site's grid connection limit and the assets that may be curtailed
  // to hold it. One limit row per site; the EMS tick reads both every pass.
  gridLimits: createRouter({
    list: authed.query(async ({ ctx }) => {
      const db = getDb();
      const rows = await db
        .select({ limit: gridLimits, siteName: sites.name, pccName: meters.name })
        .from(gridLimits)
        .leftJoin(sites, eq(gridLimits.siteId, sites.id))
        .leftJoin(meters, eq(gridLimits.pccMeterId, meters.id))
        .where(orgWhere(ctx.user, gridLimits.orgId))
        .orderBy(gridLimits.siteId);
      return rows.map((r) => ({ ...r.limit, siteName: r.siteName, pccMeterName: r.pccName }));
    }),

    upsert: operator.input(gridLimitInput).mutation(async ({ input, ctx }) => {
      const orgId = await ownerOf(ctx.user, { meterIds: [input.pccMeterId], siteId: input.siteId });
      if (input.maxImportKw == null && input.maxExportKw == null) {
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: "Set at least one of the import or export limits — a limit row with neither does nothing",
        });
      }
      const db = getDb();
      const existing = await db
        .select({ id: gridLimits.id })
        .from(gridLimits)
        .where(eq(gridLimits.siteId, input.siteId))
        .limit(1);
      if (existing[0]) {
        await db.update(gridLimits).set({ ...input, orgId }).where(eq(gridLimits.id, existing[0].id));
        return { id: existing[0].id };
      }
      const res = await db.insert(gridLimits).values({ ...input, orgId }).$returningId();
      return { id: res[0].id };
    }),

    remove: operator.input(z.object({ siteId: z.number() })).mutation(async ({ input, ctx }) => {
      assertOrgWrite(ctx.user, await siteOrg(input.siteId), "Site");
      const db = getDb();
      // The assets go with the limit: leaving them behind would make a future
      // limit on the same site silently inherit an old curtailment order.
      await db.delete(curtailmentAssets).where(eq(curtailmentAssets.siteId, input.siteId));
      await db.delete(gridLimits).where(eq(gridLimits.siteId, input.siteId));
      return { ok: true };
    }),

    assets: authed.input(z.object({ siteId: z.number() })).query(async ({ input, ctx }) => {
      assertOrgRead(ctx.user, await siteOrg(input.siteId), "Site");
      const db = getDb();
      const rows = await db
        .select({ asset: curtailmentAssets, meterName: meters.name, model: meters.model, controllable: deviceProfiles.controllable })
        .from(curtailmentAssets)
        .leftJoin(meters, eq(curtailmentAssets.meterId, meters.id))
        .leftJoin(deviceProfiles, eq(deviceProfiles.model, meters.model))
        .where(eq(curtailmentAssets.siteId, input.siteId))
        .orderBy(asc(curtailmentAssets.priority));
      return rows.map((r) => ({
        ...r.asset,
        meterName: r.meterName,
        model: r.model,
        // Without a register for it the device stays in the list and is never
        // limited; better said here than found out on a sunny day.
        canBeLimited: limitChannel((r.controllable ?? {}) as ControllableMap) !== null,
      }));
    }),

    addAsset: operator.input(assetInput).mutation(async ({ input, ctx }) => {
      await ownerOf(ctx.user, { meterIds: [input.meterId], siteId: input.siteId });
      const db = getDb();
      const dup = await db
        .select({ id: curtailmentAssets.id })
        .from(curtailmentAssets)
        .where(and(eq(curtailmentAssets.siteId, input.siteId), eq(curtailmentAssets.meterId, input.meterId)))
        .limit(1);
      if (dup[0]) throw new TRPCError({ code: "CONFLICT", message: "That device is already in the curtailment order" });
      const res = await db.insert(curtailmentAssets).values(input).$returningId();
      return { id: res[0].id };
    }),

    updateAsset: operator
      .input(z.object({ id: z.number(), patch: assetInput.partial().omit({ siteId: true, meterId: true }) }))
      .mutation(async ({ input, ctx }) => {
        const db = getDb();
        const rows = await db
          .select({ siteId: curtailmentAssets.siteId })
          .from(curtailmentAssets)
          .where(eq(curtailmentAssets.id, input.id))
          .limit(1);
        if (!rows[0]) throw new TRPCError({ code: "NOT_FOUND", message: "Curtailment asset not found" });
        assertOrgWrite(ctx.user, await siteOrg(rows[0].siteId), "Site");
        await db.update(curtailmentAssets).set(input.patch).where(eq(curtailmentAssets.id, input.id));
        return { ok: true };
      }),

    removeAsset: operator.input(z.object({ id: z.number() })).mutation(async ({ input, ctx }) => {
      const db = getDb();
      const rows = await db
        .select({ siteId: curtailmentAssets.siteId })
        .from(curtailmentAssets)
        .where(eq(curtailmentAssets.id, input.id))
        .limit(1);
      if (!rows[0]) throw new TRPCError({ code: "NOT_FOUND", message: "Curtailment asset not found" });
      assertOrgWrite(ctx.user, await siteOrg(rows[0].siteId), "Site");
      await db.delete(curtailmentAssets).where(eq(curtailmentAssets.id, input.id));
      return { ok: true };
    }),
  }),

  // What the controller wants from each device now, for whom, and whether the
  // device has it. A device that nobody commands has no row.
  state: authed.input(z.object({ meterId: z.number().optional() }).default({})).query(async ({ input, ctx }) => {
    const rows = await getDb()
      .select({ state: emsDeviceState, meterName: meters.name, controlLockedAt: meters.controlLockedAt })
      .from(emsDeviceState)
      .innerJoin(meters, eq(emsDeviceState.meterId, meters.id))
      .where(and(orgWhere(ctx.user, meters.orgId), input.meterId !== undefined ? eq(emsDeviceState.meterId, input.meterId) : undefined))
      .orderBy(asc(meters.name), asc(emsDeviceState.channel));
    return rows.map((r) => ({ ...r.state, meterName: r.meterName, controlLockedAt: r.controlLockedAt }));
  }),

  // What automation can do with a device, to say so where it is set up.
  abilities: authed.input(z.object({ meterId: z.number() })).query(async ({ input, ctx }) => {
    const [row] = await getDb()
      .select({
        orgId: meters.orgId,
        controllable: deviceProfiles.controllable,
        status: deviceProfiles.verificationStatus,
        override: deviceProfiles.allowUnverifiedControl,
      })
      .from(meters)
      .leftJoin(deviceProfiles, eq(deviceProfiles.model, meters.model))
      .where(eq(meters.id, input.meterId))
      .limit(1);
    assertOrgRead(ctx.user, row?.orgId, "Device");
    const map = (row.controllable ?? {}) as ControllableMap;
    const power = powerChannel(map);
    return {
      power: power && { minKw: power.minKw, maxKw: power.maxKw },
      limit: limitChannel(map) !== null,
      /** Setpoints are refused while the profile has not been tried on a device. */
      allowed: row.status !== null && (row.status !== "draft" || row.override === true),
    };
  }),

  // Recent automatic commands — controller decisions land in the same commands
  // audit table as manual control, distinguishable by userId null.
  autoCommands: authed
    .input(z.object({ meterId: z.number().optional(), limit: z.number().min(1).max(100).default(20) }))
    .query(async ({ input, ctx }) => {
      return getDb()
        .select({
          id: commands.id,
          meterId: commands.meterId,
          status: commands.status,
          controlKey: commands.controlKey,
          controlValue: commands.controlValue,
          origin: commands.origin,
          result: commands.result,
          createdAt: commands.createdAt,
        })
        .from(commands)
        .innerJoin(meters, eq(commands.meterId, meters.id))
        .where(
          and(
            eq(commands.kind, "control"),
            isNull(commands.userId),
            input.meterId !== undefined ? eq(commands.meterId, input.meterId) : undefined,
            orgWhere(ctx.user, meters.orgId),
          ),
        )
        .orderBy(desc(commands.id))
        .limit(input.limit);
    }),

  // v9.1/B1: optimizer-pushed EMS plans (Contract A) — read-only UI access.
  // Org-scoped via emsPlans.org_id directly (plans carry org since 0013).
  plans: authed.input(z.object({ meterId: z.number(), limit: z.number().min(1).max(50).default(10) })).query(async ({ input, ctx }) => {
    const db = getDb();
    return db
      .select({
        id: emsPlans.id,
        meterId: emsPlans.meterId,
        source: emsPlans.source,
        validFrom: emsPlans.validFrom,
        validTo: emsPlans.validTo,
        setpoints: emsPlans.setpoints,
        status: emsPlans.status,
        createdAt: emsPlans.createdAt,
      })
      .from(emsPlans)
      .where(and(eq(emsPlans.meterId, input.meterId), orgWhere(ctx.user, emsPlans.orgId)))
      .orderBy(desc(emsPlans.validFrom))
      .limit(input.limit);
  }),

  // ─── §9.5: battery state of health ─────────────────────────────────────────
  // A BESS is the most expensive thing on most of these sites and the only one
  // that wears out by being used. Warranties are written in equivalent full
  // cycles and retained capacity; before this the platform could report
  // neither.
  health: createRouter({
    list: authed.query(async ({ ctx }) => {
      const db = getDb();
      const rows = await db
        .select({ health: batteryHealth, meterName: meters.name })
        .from(batteryHealth)
        .innerJoin(meters, eq(batteryHealth.meterId, meters.id))
        .where(orgWhere(ctx.user, batteryHealth.orgId))
        .orderBy(meters.name);
      return rows.map((r) => ({ ...r.health, meterName: r.meterName }));
    }),

    // The nameplate is a fact about the hardware, not something telemetry can
    // reveal, and every derived figure is a ratio against it — so it is the one
    // input a human must supply.
    setNameplate: operator
      .input(z.object({ meterId: z.number(), nameplateKwh: z.number().finite().positive().max(100_000).nullable() }))
      .mutation(async ({ ctx, input }) => {
        const org = await meterOrg(input.meterId);
        assertOrgWrite(ctx.user, org, "Device");
        const db = getDb();
        const existing = await db
          .select({ meterId: batteryHealth.meterId })
          .from(batteryHealth)
          .where(eq(batteryHealth.meterId, input.meterId))
          .limit(1);
        if (existing[0]) {
          await db
            .update(batteryHealth)
            .set({ nameplateKwh: input.nameplateKwh })
            .where(eq(batteryHealth.meterId, input.meterId));
        } else {
          await db
            .insert(batteryHealth)
            .values({ meterId: input.meterId, nameplateKwh: input.nameplateKwh, orgId: org ?? null });
        }
        return { ok: true };
      }),

    // The measurements behind the number. A single SoH figure with no working
    // behind it is not something an operator can take to a supplier, and a
    // warranty claim is exactly that argument.
    estimates: authed
      .input(z.object({ meterId: z.number(), limit: z.number().int().min(1).max(200).default(50) }))
      .query(async ({ ctx, input }) => {
        assertOrgRead(ctx.user, await meterOrg(input.meterId), "Device");
        return getDb()
          .select()
          .from(batteryCapacityEstimates)
          .where(eq(batteryCapacityEstimates.meterId, input.meterId))
          .orderBy(desc(batteryCapacityEstimates.endedAt))
          .limit(input.limit);
      }),
  }),

  // ─── §9.3: tariffs and tariff-aware planning ───────────────────────────────
  // The EMS could discharge on a schedule and shave a peak. Neither knows what
  // electricity costs, so the thing a battery is bought for on a commercial
  // site — buy cheap, use dear — had to be approximated by a human writing
  // time windows by hand and editing them whenever the contract changed.
  tariffs: createRouter({
    list: authed.query(async ({ ctx }) => {
      const db = getDb();
      const rows = await db
        .select({ tariff: tariffs, siteName: sites.name })
        .from(tariffs)
        .leftJoin(sites, eq(tariffs.siteId, sites.id))
        .where(orgWhere(ctx.user, tariffs.orgId))
        .orderBy(desc(tariffs.createdAt));
      // One query for every tariff's periods, not one per tariff.
      const ids = rows.map((r) => r.tariff.id);
      const periods = ids.length
        ? await db.select().from(tariffPeriods).where(inArray(tariffPeriods.tariffId, ids)).orderBy(asc(tariffPeriods.id))
        : [];
      const byTariff = new Map<number, typeof periods>();
      for (const p of periods) byTariff.set(p.tariffId, [...(byTariff.get(p.tariffId) ?? []), p]);
      return rows.map((r) => ({ ...r.tariff, siteName: r.siteName, periods: byTariff.get(r.tariff.id) ?? [] }));
    }),

    create: operator
      .input(
        z.object({
          name: z.string().min(1).max(255),
          siteId: z.number().nullable().optional(),
          currency: z.string().min(1).max(8).default("EUR"),
          timezone: z.string().min(1).max(64).default("UTC"),
        }),
      )
      .mutation(async ({ ctx, input }) => {
        const siteGiven = input.siteId != null;
        const siteOrgId = input.siteId != null ? await siteOrg(input.siteId) : null;
        // undefined = no such site, which assertOrgWrite turns into a 404.
        if (siteGiven) assertOrgWrite(ctx.user, siteOrgId, "Site");
        try {
          new Intl.DateTimeFormat("en-US", { timeZone: input.timezone });
        } catch {
          throw new TRPCError({ code: "BAD_REQUEST", message: `Unknown timezone: ${input.timezone}` });
        }
        const inserted = await getDb()
          .insert(tariffs)
          .values({
            name: input.name,
            siteId: input.siteId ?? null,
            currency: input.currency,
            timezone: input.timezone,
            // A site's tariff belongs to the site's org. Stamped from the
            // caller instead, a superadmin creating one for a customer's site
            // filed it under their own org, and the optimiser — which only
            // reads the battery's org and global tariffs — never applied it.
            orgId: siteGiven ? (siteOrgId ?? null) : stampOrg(ctx.user, null),
          })
          .$returningId();
        return { id: inserted[0].id };
      }),

    remove: operator.input(z.object({ id: z.number() })).mutation(async ({ ctx, input }) => {
      const db = getDb();
      const rows = await db.select({ orgId: tariffs.orgId }).from(tariffs).where(eq(tariffs.id, input.id)).limit(1);
      if (!rows[0]) throw new TRPCError({ code: "NOT_FOUND", message: "Tariff not found" });
      assertOrgWrite(ctx.user, rows[0].orgId, "Tariff");
      await db.delete(tariffPrices).where(eq(tariffPrices.tariffId, input.id));
      await db.delete(tariffPeriods).where(eq(tariffPeriods.tariffId, input.id));
      await db.delete(tariffs).where(eq(tariffs.id, input.id));
      return { ok: true };
    }),

    addPeriod: operator
      .input(
        z.object({
          tariffId: z.number(),
          label: z.string().max(64).optional(),
          dayOfWeekMask: z.number().int().min(1).max(127).default(127),
          startMin: z.number().int().min(0).max(1439).default(0),
          endMin: z.number().int().min(0).max(1439).default(0),
          importPrice: price,
          // null, not 0: "export is not paid" and "export is paid nothing" are
          // the same number but not the same fact, and the optimiser treats
          // them differently.
          exportPrice: price.nullable().optional(),
        }),
      )
      .mutation(async ({ ctx, input }) => {
        const db = getDb();
        const rows = await db.select({ orgId: tariffs.orgId }).from(tariffs).where(eq(tariffs.id, input.tariffId)).limit(1);
        if (!rows[0]) throw new TRPCError({ code: "NOT_FOUND", message: "Tariff not found" });
        assertOrgWrite(ctx.user, rows[0].orgId, "Tariff");
        const inserted = await db
          .insert(tariffPeriods)
          .values({
            tariffId: input.tariffId,
            label: input.label ?? null,
            dayOfWeekMask: input.dayOfWeekMask,
            startMin: input.startMin,
            endMin: input.endMin,
            importPrice: input.importPrice,
            exportPrice: input.exportPrice ?? null,
          })
          .$returningId();
        return { id: inserted[0].id };
      }),

    removePeriod: operator.input(z.object({ id: z.number() })).mutation(async ({ ctx, input }) => {
      const db = getDb();
      const rows = await db
        .select({ orgId: tariffs.orgId })
        .from(tariffPeriods)
        .innerJoin(tariffs, eq(tariffPeriods.tariffId, tariffs.id))
        .where(eq(tariffPeriods.id, input.id))
        .limit(1);
      if (!rows[0]) throw new TRPCError({ code: "NOT_FOUND", message: "Period not found" });
      assertOrgWrite(ctx.user, rows[0].orgId, "Tariff");
      await db.delete(tariffPeriods).where(eq(tariffPeriods.id, input.id));
      return { ok: true };
    }),

    importPrices: operator
      .input(
        z.object({
          tariffId: z.number(),
          source: z.string().min(1).max(64).default("manual"),
          prices: z
            .array(z.object({ start: z.date(), importPrice: price, exportPrice: price.nullable().optional() }))
            .min(1)
            .max(MAX_PRICES),
        }),
      )
      .mutation(async ({ ctx, input }) => {
        const rows = await getDb().select({ orgId: tariffs.orgId }).from(tariffs).where(eq(tariffs.id, input.tariffId)).limit(1);
        assertOrgWrite(ctx.user, rows[0]?.orgId, "Tariff");
        const prices = input.prices.map((p) => ({ ...p, exportPrice: p.exportPrice ?? null }));
        return { imported: await importPrices(input.tariffId, input.source, prices) };
      }),
  }),

  // Per-battery economics, and the planner that uses them.
  economics: createRouter({
    list: authed.query(async ({ ctx }) => {
      const db = getDb();
      const rows = await db
        .select({ econ: batteryEconomics, meterName: meters.name })
        .from(batteryEconomics)
        .innerJoin(meters, eq(batteryEconomics.meterId, meters.id))
        .where(orgWhere(ctx.user, batteryEconomics.orgId))
        .orderBy(meters.name);
      return rows.map((r) => ({ ...r.econ, meterName: r.meterName }));
    }),

    set: operator
      .input(
        z.object({
          meterId: z.number(),
          maxPowerKw: z.number().finite().positive().max(100_000),
          roundTripEfficiency: z.number().finite().min(0.1).max(1),
          minSocPct: z.number().finite().min(0).max(100),
          maxSocPct: z.number().finite().min(0).max(100),
          cycleCost: z.number().finite().min(0),
          optimizerEnabled: z.boolean().default(false),
        }),
      )
      .mutation(async ({ ctx, input }) => {
        if (input.maxSocPct <= input.minSocPct) {
          throw new TRPCError({ code: "BAD_REQUEST", message: "maxSoc must be above minSoc" });
        }
        const org = await meterOrg(input.meterId);
        assertOrgWrite(ctx.user, org, "Device");
        const db = getDb();
        const { meterId, ...rest } = input;
        await db
          .insert(batteryEconomics)
          .values({ meterId, ...rest, orgId: org ?? null })
          .onDuplicateKeyUpdate({ set: rest });
        // Now, not in a quarter of an hour: what was switched off must stop
        // commanding the battery, what was changed must show in the plan.
        const { skipped } = await optimizeBattery(meterId);
        return { ok: true, notPlanned: rest.optimizerEnabled ? skipped : null };
      }),

    // What the planner WOULD do, from the same function that does it. An
    // operator should be able to see the plan before letting it command a
    // battery, and a preview running different code from the real path would
    // be worth nothing.
    preview: authed.input(z.object({ meterId: z.number() })).query(async ({ ctx, input }) => {
      assertOrgRead(ctx.user, await meterOrg(input.meterId), "Device");
      return optimizeBattery(input.meterId, true);
    }),
  }),
});
