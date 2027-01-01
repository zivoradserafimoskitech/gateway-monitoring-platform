// §9.5: the sweep that turns telemetry into battery health.
//
// The decisions are pure and live in ./soh.ts. This walks each battery's
// samples forward from a stored cursor, feeds them through those functions,
// and persists the result.
//
// Cursor-based rather than "read the last N minutes": a restart, a slow tick
// or a backfill must not double-count throughput or skip a stretch, and both
// mistakes are invisible in the output — they just quietly make a battery look
// more or less worn than it is.
//
// Samples come from the telemetry store, never from a table directly. The
// first version queried the MySQL telemetry table, and a production install
// keeps its telemetry in TimescaleDB, where that table is empty: every sweep
// found nothing, so no battery ever got a cycle count or a health figure, and
// nothing anywhere said so.
import { asc, eq, inArray, sql } from "drizzle-orm";
import { getDb } from "../queries/connection";
import { batteryCapacityEstimates, batteryHealth, meters } from "@db/schema";
import { withLease } from "../lib/leader";
import { getTelemetryStore } from "../telemetry";
import {
  blendSoh,
  capacityFromWindow,
  cursorAfterSilence,
  efcDelta,
  samplesFromBuckets,
  sohPercent,
  sohReadRange,
  throughputDelta,
  windowStep,
  SOH_BUCKET_MS,
  type SocSample,
  type WindowState,
} from "./soh";

const SWEEP_MS = 5 * 60_000;
const DAY_MS = 86_400_000;
/** Buckets processed per battery per sweep. Bounded so a long backlog is
 *  worked off over several ticks instead of in one very long query. */
const PAGE = 5_000;

interface HealthRow {
  meterId: number;
  nameplateKwh: number | null;
  efc: number;
  throughputDischargedKwh: number;
  throughputChargedKwh: number;
  sohPct: number | null;
  sohSamples: number;
  lastTs: Date | null;
  lastSocPct: number | null;
  lastPowerKw: number | null;
  windowSocStart: number | null;
  windowKwh: number | null;
  windowStartedAt: Date | null;
  orgId: number | null;
}

/** Advance one battery's health figures. */
export async function trackBattery(row: HealthRow): Promise<void> {
  const db = getDb();
  const store = getTelemetryStore();
  const cursorMs = row.lastTs?.getTime() ?? null;
  // One that keeps up need not ask where its samples begin.
  const oldestMs = cursorMs !== null && Date.now() - cursorMs < DAY_MS ? cursorMs : (await store.oldestSample([row.meterId])).get(row.meterId);
  const range = oldestMs === undefined ? null : sohReadRange(cursorMs, Date.now(), oldestMs, { maxBuckets: PAGE });
  if (!range) return;
  const samples = samplesFromBuckets(
    await store.buckets(row.meterId, ["socPercent", "batteryPowerKw"], range.firstBucketMs, range.lastBucketMs + SOH_BUCKET_MS, SOH_BUCKET_MS / 1000),
  );
  if (samples.length === 0) {
    const moveTo = cursorAfterSilence(cursorMs, range);
    if (moveTo === null) return;
    // Long enough without data that neither the integral nor an open window
    // can survive it, so both are dropped along with the last reading.
    await db
      .update(batteryHealth)
      .set({
        lastTs: new Date(moveTo),
        lastSocPct: null,
        lastPowerKw: null,
        windowSocStart: null,
        windowKwh: null,
        windowStartedAt: null,
      })
      .where(eq(batteryHealth.meterId, row.meterId));
    return;
  }

  let prev: SocSample | null =
    row.lastTs && (row.lastSocPct !== null || row.lastPowerKw !== null)
      ? { ts: row.lastTs, socPercent: row.lastSocPct, batteryPowerKw: row.lastPowerKw }
      : null;
  let window: WindowState | null =
    row.windowSocStart !== null ? { socStart: row.windowSocStart, dischargedKwh: row.windowKwh ?? 0 } : null;
  // A window opened before window_started_at existed has no stored start; the
  // previous cursor is the best that row can offer.
  let windowStartedAt: Date | null =
    row.windowSocStart !== null ? (row.windowStartedAt ?? row.lastTs ?? samples[0].ts) : null;

  let efc = row.efc;
  let discharged = row.throughputDischargedKwh;
  let charged = row.throughputChargedKwh;
  let soh = row.sohPct;
  let sohSamples = row.sohSamples;
  let lastEstimateAt: Date | null = null;

  for (const s of samples) {
    if (prev && prev.socPercent !== null && s.socPercent !== null) {
      efc += efcDelta(prev.socPercent, s.socPercent);
    }
    if (prev) {
      const t = throughputDelta(prev, s);
      discharged += t.dischargedKwh;
      charged += t.chargedKwh;
    }

    const step = windowStep(window, prev, s);
    if (step.kind === "open") {
      window = step.next;
      windowStartedAt = s.ts;
    } else if (step.kind === "accumulate") {
      window = step.next;
    } else if (step.kind === "close") {
      const measured = capacityFromWindow(step.window);
      if (measured !== null && row.nameplateKwh !== null) {
        const pct = sohPercent(measured, row.nameplateKwh);
        if (pct !== null) {
          soh = blendSoh(soh, pct);
          sohSamples += 1;
          lastEstimateAt = s.ts;
          // The working is kept, not just the conclusion: a warranty claim is
          // an argument, and a single blended percentage is not something an
          // operator can put in front of a supplier.
          await db.insert(batteryCapacityEstimates).values({
            meterId: row.meterId,
            startedAt: windowStartedAt ?? s.ts,
            endedAt: s.ts,
            socStart: step.window.socStart,
            socEnd: step.window.socEnd,
            dischargedKwh: step.window.dischargedKwh,
            estimatedKwh: measured,
            sohPct: pct,
            orgId: row.orgId,
          });
        }
      }
      window = null;
      windowStartedAt = null;
    } else {
      window = step.next;
    }
    prev = s;
  }

  const last = samples[samples.length - 1];
  await db
    .update(batteryHealth)
    .set({
      efc,
      throughputDischargedKwh: discharged,
      throughputChargedKwh: charged,
      sohPct: soh,
      sohSamples,
      ...(lastEstimateAt ? { lastEstimateAt } : {}),
      lastTs: last.ts,
      lastSocPct: last.socPercent,
      lastPowerKw: last.batteryPowerKw,
      windowSocStart: window?.socStart ?? null,
      windowKwh: window?.dischargedKwh ?? null,
      windowStartedAt: window ? windowStartedAt : null,
    })
    .where(eq(batteryHealth.meterId, row.meterId));
}

/** Create a health row for every BESS that does not have one yet. */
async function ensureRows(): Promise<void> {
  const db = getDb();
  const bess = await db
    .select({ id: meters.id, orgId: meters.orgId })
    .from(meters)
    .where(eq(meters.deviceType, "bess"));
  if (bess.length === 0) return;
  const existing = await db
    .select({ meterId: batteryHealth.meterId })
    .from(batteryHealth)
    .where(
      inArray(
        batteryHealth.meterId,
        bess.map((b) => b.id),
      ),
    );
  const have = new Set(existing.map((e) => e.meterId));
  const missing = bess.filter((b) => !have.has(b.id));
  if (missing.length === 0) return;
  await db
    .insert(batteryHealth)
    .values(missing.map((b) => ({ meterId: b.id, orgId: b.orgId })))
    // A concurrent sweep may have created it first; taking its row is fine.
    .onDuplicateKeyUpdate({ set: { orgId: sql`org_id` } });
}

export async function sohSweep(): Promise<{ tracked: number }> {
  await ensureRows();
  const db = getDb();
  // Furthest-behind first. A bare limit with no order is whatever 200 rows the
  // database hands back first — on a fleet of more than 200 batteries, the
  // same 200 every sweep, and the rest never tracked at all. Ordered by
  // cursor, every battery that is processed moves to the back of the queue,
  // and a new one (no cursor yet; NULL sorts first) starts on the next sweep.
  const rows = await db.select().from(batteryHealth).orderBy(asc(batteryHealth.lastTs)).limit(200);
  let tracked = 0;
  for (const r of rows) {
    try {
      await trackBattery({
        meterId: r.meterId,
        nameplateKwh: r.nameplateKwh,
        efc: r.efc,
        throughputDischargedKwh: r.throughputDischargedKwh,
        throughputChargedKwh: r.throughputChargedKwh,
        sohPct: r.sohPct,
        sohSamples: r.sohSamples,
        lastTs: r.lastTs,
        lastSocPct: r.lastSocPct,
        lastPowerKw: r.lastPowerKw,
        windowSocStart: r.windowSocStart,
        windowKwh: r.windowKwh,
        windowStartedAt: r.windowStartedAt,
        orgId: r.orgId,
      });
      tracked++;
    } catch (e) {
      console.warn(`[soh] meter ${r.meterId}:`, e instanceof Error ? e.message : e);
    }
  }
  return { tracked };
}

let timer: NodeJS.Timeout | null = null;
export function startSohLoop(): void {
  if (timer) return;
  timer = setInterval(() => {
    // Leased: two replicas walking the same cursor would both advance it and
    // each would book part of the throughput, so the fleet would quietly
    // under-count how hard its batteries had been worked. The lease outlives
    // the interval: at the 90 s default it lapsed between five-minute ticks,
    // so whichever replica ticked next took it, and a sweep that ran past
    // 90 s could be joined halfway through by another.
    withLease("battery-soh", () => sohSweep(), { ttlMs: 2 * SWEEP_MS }).catch((e) =>
      console.warn("[soh] sweep failed:", e instanceof Error ? e.message : e),
    );
  }, SWEEP_MS);
  timer.unref?.();
  console.log("[soh] battery health tracker started");
}
