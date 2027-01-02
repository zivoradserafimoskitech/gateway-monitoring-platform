// What becomes of the samples: each quarter of an hour is summarised once it is
// over, the states in which devices were are compared with what was put down
// about them, and samples are deleted when they are old enough.
//
// One replica at a time does this, every minute, in small steps that can be
// repeated: what comes out depends on nothing but the samples.
import { eq, isNotNull } from "drizzle-orm";
import { meters, orgs } from "@db/schema";
import { putRight } from "../events/states";
import { env } from "../lib/env";
import { guarded } from "../lib/error-reporting";
import { withLease } from "../lib/leader";
import { getDb } from "../queries/connection";
import { getTelemetryStore } from "./store";
import { QUARTER_MS, quarterOf, summarise } from "./summary";
import type { Expired, LateNote, Progress, TelemetryStore } from "./types";

const EVERY_MS = 60_000;
/** A quarter is summarised this long after it is over. What is written later
 *  than LATE_MS (arrived.ts) leaves a note, so nothing falls in between. */
const READY_MS = 150_000;
/** After this long, the rest waits for the next run. */
const WORK_MS = 40_000;
const DEVICES_AT_ONCE = 50;
const NOTES_AT_ONCE = 1_000;
const HOUR_MS = 3_600_000;
const STEP_MS = 6 * HOUR_MS;
const DAY_MS = 24 * HOUR_MS;

const hourOf = (ms: number) => Math.floor(ms / HOUR_MS) * HOUR_MS;

/** Summarise the samples of these devices from the beginning of an hour.
 *  `done`: up to where that has been done before. */
async function summariseHours(store: TelemetryStore, meterIds: number[], from: number, to: number, done?: number): Promise<void> {
  for (let i = 0; i < meterIds.length; i += DEVICES_AT_ONCE) {
    const ids = meterIds.slice(i, i + DEVICES_AT_ONCE);
    const samples = await store.samples(ids, from, to);
    const quarters = summarise(samples);
    if (quarters.length === 0) continue;
    // What is not done yet has its turn later. Its samples may be coming in now.
    const ready = Math.min(to, done ?? to);
    await putRight(store, ready < to ? samples.filter((s) => s.at < ready) : samples, { from, to: ready, until: done });
    // Hours that were summarised before there were quarters make way for them,
    // unless some of their samples have been deleted since.
    const hours = new Map((await store.summaries(ids, from, to, {})).filter((s) => s.minutes === 60).map((s) => [`${s.meterId}/${s.start}`, s]));
    if (hours.size === 0) {
      await store.saveSummaries(quarters);
      continue;
    }
    const found = new Map<string, number>();
    const hourKey = (q: { meterId: number; start: number }) => `${q.meterId}/${hourOf(q.start)}`;
    for (const q of quarters) found.set(hourKey(q), (found.get(hourKey(q)) ?? 0) + q.samples);
    const complete = (key: string) => (found.get(key) ?? 0) >= (hours.get(key)?.samples ?? 0);
    await store.saveSummaries(
      quarters.filter((q) => complete(hourKey(q))),
      [...hours].filter(([key]) => found.has(key) && complete(key)).map(([, h]) => h),
    );
  }
}

/** Quarters that got samples after they were summarised, once more. */
async function summariseLate(store: TelemetryStore, notes: LateNote[], done: number): Promise<void> {
  // One gateway that was away sends hours of samples of all its devices: the
  // same hours of several devices are read together.
  const hours = new Map<number, Set<number>>();
  for (const n of notes) {
    const ids = hours.get(n.meterId);
    if (ids) ids.add(hourOf(n.start));
    else hours.set(n.meterId, new Set([hourOf(n.start)]));
  }
  const together = new Map<string, { from: number; to: number; meterIds: number[] }>();
  for (const [meterId, starts] of hours) {
    const sorted = [...starts].sort((a, b) => a - b);
    for (let i = 0; i < sorted.length; ) {
      const from = sorted[i];
      let to = from + HOUR_MS;
      for (i++; i < sorted.length && sorted[i] === to && to - from < STEP_MS; i++) to += HOUR_MS;
      const key = `${from}/${to}`;
      const same = together.get(key);
      if (same) same.meterIds.push(meterId);
      else together.set(key, { from, to, meterIds: [meterId] });
    }
  }
  for (const { from, to, meterIds } of together.values()) await summariseHours(store, meterIds, from, to, done);
}

/** How long each organisation keeps its samples. By whole days: whatever day it
 *  is in the store, there is something to delete once a day and not every time. */
export async function expired(now: number, doneTo: number): Promise<Expired> {
  const rows = await getDb().select({ id: meters.id, days: orgs.telemetryRawDays }).from(meters).leftJoin(orgs, eq(orgs.id, meters.orgId));
  const cutoff = (days: number) => Math.min(Math.floor(now / DAY_MS) * DAY_MS - days * DAY_MS, doneTo);
  const byDays = new Map<number, number[]>();
  for (const { id, days } of rows) {
    if (days === null || days === env.telemetryRawDays) continue;
    const ids = byDays.get(days);
    if (ids) ids.push(id);
    else byDays.set(days, [id]);
  }
  return {
    groups: [...byDays].map(([days, meterIds]) => ({ meterIds, before: cutoff(days) })),
    before: cutoff(env.telemetryRawDays),
  };
}

/** Before the first run there were samples, but no newest values. A device that
 *  is away would have none until it is back. */
async function knowNewest(store: TelemetryStore): Promise<void> {
  const devices = await getDb().select({ id: meters.id, seen: meters.lastSeenAt }).from(meters).where(isNotNull(meters.lastSeenAt));
  for (const { id, seen } of devices) {
    const last = await store.samples([id], seen!.getTime() - QUARTER_MS, seen!.getTime() + 60_000);
    await store.noteNewest(last.map((s) => ({ meterId: id, ts: new Date(s.at), values: s.values })));
  }
}

let purgedAt = 0;

/** One run. Returns how far the samples are summarised. */
export async function upkeep(now = Date.now(), store = getTelemetryStore()): Promise<Progress> {
  const until = Date.now() + WORK_MS;
  const ids = (await getDb().select({ id: meters.id }).from(meters).orderBy(meters.id)).map((r) => r.id);
  const ready = quarterOf(now - READY_MS);

  let done = await store.progress();
  if (!done) {
    // The first run: from here on forwards, and the past step by step.
    await knowNewest(store);
    done = { from: ready, to: ready };
    await store.saveProgress(done);
  }

  while (done.to < ready) {
    const to = Math.min(ready, done.to + STEP_MS);
    for (let i = 0; i < ids.length; i += DEVICES_AT_ONCE) {
      const samples = await store.samples(ids.slice(i, i + DEVICES_AT_ONCE), done.to, to);
      await store.saveSummaries(summarise(samples));
      await putRight(store, samples, { from: done.to, to });
    }
    done = { ...done, to };
    await store.saveProgress(done);
  }

  let notes: LateNote[] = [];
  while (Date.now() < until && (notes = await store.late(NOTES_AT_ONCE)).length > 0) {
    // Earlier ones are among the past that is still to be done, later ones will
    // be read when their time comes.
    const { from, to } = done;
    await summariseLate(store, notes.filter((n) => n.start >= (from ?? 0) && n.start < to), to);
    await store.settled(notes);
  }

  if (done.from !== null) {
    const oldest = Math.min(...(await store.oldestSample(ids)).values());
    while (done.from !== null && Date.now() < until) {
      const to: number = done.from;
      const from = hourOf(to - 1) - STEP_MS + HOUR_MS;
      if (oldest < to) await summariseHours(store, ids, from, to);
      done = { ...done, from: oldest < from ? from : null };
      await store.saveProgress(done);
      if (done.from === null) console.log("[telemetry] the samples of the past are summarised");
    }
  }

  // Only what is summarised may go, and what came late is before it was not.
  if (done.from === null && notes.length === 0 && now - purgedAt > HOUR_MS && Date.now() < until) {
    const { deleted, finished } = await store.purge(await expired(now, done.to), until - Date.now());
    if (finished) purgedAt = now;
    if (deleted > 0) console.log(`[telemetry] ${deleted} samples were old enough to be deleted`);
  }
  return done;
}

let timer: NodeJS.Timeout | null = null;

export function startUpkeepLoop(): void {
  if (timer) return;
  const run = guarded("telemetry-upkeep", () => withLease("telemetry-upkeep", () => upkeep(), { holdForMs: 30 * 60_000 }));
  timer = setInterval(() => void run(), EVERY_MS);
  timer.unref();
  void run();
}
