// §9.3: plans for the batteries, from tariffs.
//
// It writes ems_plans rows through the SAME path an external optimiser uses
// (v9 Contract A), so the controller, the guard on the state of charge, the
// whitelist, the verification gate and the command audit trail are all
// unchanged. This adds a planner, not a second thing that commands plant.
//
// A plan starts from what is in the battery now, and is made anew every
// quarter of an hour. The one before was made from an estimate of the state of
// charge that is measured by now.
import { and, asc, eq, gt, gte, isNull, lt, ne, or } from "drizzle-orm";
import { getDb } from "../queries/connection";
import {
  batteryEconomics,
  batteryHealth,
  deviceProfiles,
  emsPlans,
  meters,
  tariffPeriods,
  tariffPrices,
  tariffs,
} from "@db/schema";
import { withLease } from "../lib/leader";
import { getTelemetryStore } from "../telemetry";
import { abilities, abilityColumns } from "./abilities";
import { planBattery, type PlanReason, type PlanResult } from "./planner";
import { pickTariff, priceCurve } from "./tariff";

const HOUR_MS = 3_600_000;
/** How far ahead to plan. A day-ahead market publishes a day; a time-of-use
 *  contract repeats, so more horizon adds nothing but churn. */
const HORIZON_H = Math.min(72, Math.max(1, Number(process.env.OPTIMIZER_HORIZON_HOURS) || 24));
const SWEEP_MS = 15 * 60_000;
const SOURCE = "tariff-optimizer";

/** The tariff that applies to a battery: its site's, else the org default,
 *  else a global one — see pickTariff for the rule. */
async function tariffFor(siteId: number | null, orgId: number | null) {
  const db = getDb();
  const rows = await db
    .select()
    .from(tariffs)
    .where(
      and(
        eq(tariffs.enabled, true),
        orgId === null ? isNull(tariffs.orgId) : or(eq(tariffs.orgId, orgId), isNull(tariffs.orgId)),
        siteId === null ? isNull(tariffs.siteId) : or(eq(tariffs.siteId, siteId), isNull(tariffs.siteId)),
      ),
    );
  return pickTariff(rows, siteId, orgId);
}

/** Shown to people in their language: t.tariff.reasons. */
export type SkipReason =
  | PlanReason
  | "not_configured"
  | "disabled"
  | "no_device"
  | "no_nameplate"
  | "no_tariff"
  | "no_soc"
  | "no_setpoint"
  | "not_verified"
  | "other_plan";

export interface OptimizeOutcome {
  meterId: number;
  plan: PlanResult | null;
  /** The state of charge the plan starts from; null when the battery has not
   *  reported one lately (only a preview goes on without). */
  socPct: number | null;
  currency: string | null;
  /** Null when a plan was written; otherwise why not. */
  skipped: SkipReason | null;
}

/** Plans whose basis is gone — the prices, the capacity, the permission to
 *  plan — must not go on commanding a battery until they expire. */
async function withdraw(meterId: number): Promise<void> {
  await getDb()
    .update(emsPlans)
    .set({ status: "superseded" })
    .where(and(eq(emsPlans.meterId, meterId), eq(emsPlans.source, SOURCE), eq(emsPlans.status, "active")));
}

/**
 * Build (and store) a plan for one battery.
 *
 * `dryRun` returns the plan without writing it, which is what the UI preview
 * uses: an operator should be able to see what the optimiser WOULD do before
 * letting it do it, and the preview must come from the same function as the
 * real thing or it is worth nothing.
 */
export async function optimizeBattery(meterId: number, dryRun = false, now = new Date()): Promise<OptimizeOutcome> {
  const db = getDb();
  let currency: string | null = null;
  let socPct: number | null = null;
  const skip = async (skipped: SkipReason, { keep = false } = {}): Promise<OptimizeOutcome> => {
    if (!dryRun && !keep) await withdraw(meterId);
    return { meterId, plan: null, socPct, currency, skipped };
  };

  const [econ] = await db.select().from(batteryEconomics).where(eq(batteryEconomics.meterId, meterId)).limit(1);
  if (!econ) return skip("not_configured");
  if (!dryRun && !econ.optimizerEnabled) return skip("disabled");

  const [meter] = await db
    .select({ siteId: meters.siteId, orgId: meters.orgId, ...abilityColumns })
    .from(meters)
    .leftJoin(deviceProfiles, eq(deviceProfiles.model, meters.model))
    .where(eq(meters.id, meterId))
    .limit(1);
  if (!meter) return skip("no_device");
  const { power, allowed } = abilities(meter);
  if (!power) return skip("no_setpoint");
  if (!allowed) return skip("not_verified");

  // Capacity comes from the MEASURED nameplate in battery_health, not from a
  // second copy here: one capacity figure, so a plan cannot be built against a
  // number that disagrees with the one the health page reports.
  const [health] = await db
    .select({ nameplateKwh: batteryHealth.nameplateKwh, sohPct: batteryHealth.sohPct })
    .from(batteryHealth)
    .where(eq(batteryHealth.meterId, meterId))
    .limit(1);
  if (!health?.nameplateKwh) return skip("no_nameplate");
  // Plan against what the battery can hold NOW, not what it could when new. A
  // plan built on nameplate after years of fade schedules energy that is not
  // there, and the shortfall shows up as a missed discharge at the one hour
  // the plan existed to cover.
  const capacityKwh = health.nameplateKwh * Math.min(1, (health.sohPct ?? 100) / 100);

  const tariff = await tariffFor(meter.siteId, meter.orgId);
  if (!tariff) return skip("no_tariff");
  currency = tariff.currency;

  const fromMs = Math.floor(now.getTime() / 1000) * 1000; // the table keeps seconds
  const toMs = Math.floor(fromMs / HOUR_MS) * HOUR_MS + HORIZON_H * HOUR_MS;
  const [periods, prices] = await Promise.all([
    db.select().from(tariffPeriods).where(eq(tariffPeriods.tariffId, tariff.id)).orderBy(asc(tariffPeriods.id)),
    db
      .select()
      .from(tariffPrices)
      .where(
        and(
          eq(tariffPrices.tariffId, tariff.id),
          gte(tariffPrices.hourStart, new Date(fromMs - HOUR_MS)),
          lt(tariffPrices.hourStart, new Date(toMs)),
        ),
      ),
  ]);
  const curve = priceCurve(
    fromMs,
    toMs,
    periods,
    prices.map((p) => ({ startMs: p.hourStart.getTime(), importPrice: p.importPrice, exportPrice: p.exportPrice })),
    tariff.timezone,
  );

  socPct = (await getTelemetryStore().recentForControl([meterId])).get(meterId)?.socPercent?.value ?? null;
  // The plan of a quarter of an hour ago knew it; that one stays in force.
  if (socPct === null && !dryRun) return skip("no_soc", { keep: true });

  const plan = planBattery(
    curve,
    {
      capacityKwh,
      // Some can only be told to discharge, and charge by themselves.
      maxChargeKw: Math.min(econ.maxPowerKw, -power.minKw),
      maxDischargeKw: Math.min(econ.maxPowerKw, power.maxKw),
      roundTripEfficiency: econ.roundTripEfficiency,
      minSocPct: econ.minSocPct,
      maxSocPct: econ.maxSocPct,
      cycleCost: econ.cycleCost,
    },
    socPct ?? econ.minSocPct,
  );
  if (dryRun) return { meterId, plan, socPct, currency, skipped: plan.reason };
  if (plan.setpoints.length === 0) return skip(plan.reason ?? "no_prices");

  // Somebody who sends plans through the API has the better information.
  const [other] = await db
    .select({ id: emsPlans.id })
    .from(emsPlans)
    .where(and(eq(emsPlans.meterId, meterId), eq(emsPlans.status, "active"), ne(emsPlans.source, SOURCE), gt(emsPlans.validTo, now)))
    .limit(1);
  if (other) return skip("other_plan");

  await db.transaction(async (tx) => {
    await tx
      .update(emsPlans)
      .set({ status: "superseded" })
      .where(and(eq(emsPlans.meterId, meterId), eq(emsPlans.source, SOURCE), eq(emsPlans.status, "active")));
    await tx.insert(emsPlans).values({
      meterId,
      // ems_plans.org_id is NOT NULL and unsigned, so a device with no org gets
      // 0: owned by no tenant and visible to superadmins only, like the device
      // itself. The -1 that org-scoped reads use to match nothing would be
      // rejected by the column.
      orgId: meter.orgId ?? 0,
      source: SOURCE,
      validFrom: new Date(fromMs),
      validTo: new Date(curve[curve.length - 1].to),
      setpoints: plan.setpoints,
      // The plan carries the SoC limits it was built against, so the controller
      // enforces the same envelope the arithmetic assumed instead of a wider one
      // configured elsewhere.
      minSoc: econ.minSocPct,
      maxSoc: econ.maxSocPct,
      status: "active",
    });
  });
  return { meterId, plan, socPct, currency, skipped: null };
}

/** Batteries read per query while sweeping. */
const SWEEP_PAGE = 100;

export async function optimizerSweep(now = new Date()): Promise<{ planned: number; skipped: number }> {
  const db = getDb();
  let planned = 0;
  let skipped = 0;
  // Every enabled battery, a page at a time in id order. The first version
  // read one unordered page of 100 and stopped, so on a larger fleet the same
  // hundred were planned every sweep and the rest never were.
  let after = 0;
  for (;;) {
    const rows = await db
      .select({ meterId: batteryEconomics.meterId })
      .from(batteryEconomics)
      .where(and(eq(batteryEconomics.optimizerEnabled, true), gt(batteryEconomics.meterId, after)))
      .orderBy(asc(batteryEconomics.meterId))
      .limit(SWEEP_PAGE);
    for (const r of rows) {
      try {
        const out = await optimizeBattery(r.meterId, false, now);
        if (out.skipped === null) planned++;
        else {
          skipped++;
          console.log(`[optimizer] meter ${r.meterId} not planned: ${out.skipped}`);
        }
      } catch (e) {
        skipped++;
        console.warn(`[optimizer] meter ${r.meterId} failed:`, e instanceof Error ? e.message : e);
      }
    }
    if (rows.length < SWEEP_PAGE) break;
    after = rows[rows.length - 1].meterId;
  }
  return { planned, skipped };
}

let timer: NodeJS.Timeout | null = null;
export function startOptimizerLoop(): void {
  if (timer) return;
  const sweep = (): void => {
    // Leased: two replicas would each write a plan, and the controller would
    // execute whichever landed last — a coin toss between two plans built from
    // the same prices is still a coin toss.
    withLease("tariff-optimizer", () => optimizerSweep(), { ttlMs: 2 * SWEEP_MS }).catch((e) =>
      console.warn("[optimizer] sweep failed:", e instanceof Error ? e.message : e),
    );
  };
  // Soon after the start as well, once the devices have reported.
  setTimeout(sweep, 60_000).unref?.();
  timer = setInterval(sweep, SWEEP_MS);
  timer.unref?.();
  console.log("[optimizer] tariff planner started");
}
