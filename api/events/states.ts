// The states devices have been in: every change, with the moment from which on
// it was so, in state_changes.
//
// It is put down twice. At once, by comparing what arrives with what was the
// newest (telemetry/arrived.ts), so that it can be seen within a second. And
// once more by the samples of a quarter of an hour when they are complete
// (telemetry/upkeep.ts): what came out of order, had been waiting in a gateway
// or got lost on the way here is in its place then. So the record says what the
// samples say, for longer than they are kept.
import { and, count, gte, inArray, lt } from "drizzle-orm";
import { comeAndGone, type StateDef } from "@contracts/profiles";
import { stateChanges } from "@db/schema";
import { fleet } from "../ingest/fleet";
import { getDb } from "../queries/connection";
import type { Sample } from "../telemetry/summary";
import type { MetricOf, StateChange, TelemetryStore } from "../telemetry/types";

const DAY_MS = 86_400_000;
/** Of one state of one device. A contact that chatters would fill the record and
 *  bury everything else in it. */
export const MOST_A_DAY = 1_000;
/** A value further away than this says nothing about what was before. */
const REACH_MS = DAY_MS;
const ROWS_AT_ONCE = 1_000;
const SAID_ONCE_IN_MS = 60_000;

const nameOf = (meterId: number, metric: string): string => `${meterId}/${metric}`;
const isAnother = (def: StateDef, was: number, value: number): boolean => {
  if (was === value) return false;
  const { come, gone } = comeAndGone(def, was, value);
  return come.length + gone.length > 0;
};

/** What the numbers of each state of a device mean, by its profile. */
async function definitions(): Promise<(meterId: number) => Record<string, StateDef>> {
  const { devices, profiles } = await fleet();
  return (meterId) => profiles.get(devices.get(meterId)?.model ?? "")?.states ?? {};
}

async function putDown(changes: StateChange[]): Promise<void> {
  const db = getDb();
  const days = new Map<number, StateChange[]>();
  for (const c of changes) {
    const day = Math.floor(c.at / DAY_MS) * DAY_MS;
    const its = days.get(day);
    if (its) its.push(c);
    else days.set(day, [c]);
  }
  for (const [day, its] of days) {
    const rows = await db
      .select({ meterId: stateChanges.meterId, metric: stateChanges.metric, n: count() })
      .from(stateChanges)
      .where(
        and(
          inArray(stateChanges.meterId, [...new Set(its.map((c) => c.meterId))]),
          gte(stateChanges.at, new Date(day)),
          lt(stateChanges.at, new Date(day + DAY_MS)),
        ),
      )
      .groupBy(stateChanges.meterId, stateChanges.metric);
    const there = new Map(rows.map((r) => [nameOf(r.meterId, r.metric), r.n]));
    const fit = its.flatMap(({ at, ...c }) => {
      const n = (there.get(nameOf(c.meterId, c.metric)) ?? 0) + 1;
      there.set(nameOf(c.meterId, c.metric), n);
      return n > MOST_A_DAY ? [] : [{ ...c, at: new Date(at), tooMany: n === MOST_A_DAY }];
    });
    for (let i = 0; i < fit.length; i += ROWS_AT_ONCE) await db.insert(stateChanges).values(fit.slice(i, i + ROWS_AT_ONCE));
  }
}

let saidAt = 0;

/** What the store found out while it was writing samples. Nobody waits for it:
 *  what goes wrong here is put right with the rest of its quarter. */
export async function noteChanges(changes: StateChange[]): Promise<void> {
  try {
    const statesOf = await definitions();
    await putDown(
      changes.filter((c) => {
        const def = statesOf(c.meterId)[c.metric];
        return def !== undefined && isAnother(def, c.was, c.value);
      }),
    );
  } catch (err) {
    if (Date.now() - saidAt < SAID_ONCE_IN_MS) return;
    saidAt = Date.now();
    console.error("[events] changes of states will be put down later:", err instanceof Error ? err.message : err);
  }
}

interface Followed extends MetricOf {
  def: StateDef;
  samples: Sample[];
  /** As far as it has been followed. */
  last?: number;
}

/** The states there are in these samples, which are in order of device. */
async function statesAmong(samples: Sample[]): Promise<Followed[]> {
  const statesOf = await definitions();
  const found: Followed[] = [];
  for (let i = 0; i < samples.length; ) {
    const { meterId } = samples[i];
    let end = i;
    while (end < samples.length && samples[end].meterId === meterId) end++;
    const own = samples.slice(i, end);
    for (const [key, def] of Object.entries(statesOf(meterId))) {
      if (own.some((s) => s.values[key] !== undefined)) found.push({ meterId, key, def, samples: own });
    }
    i = end;
  }
  return found;
}

/**
 * Makes the record from `from` to `to` say what the samples of that time say,
 * in order of device and time. `until`: how far the record has been put right
 * before. Is that later than `to`, the first value after these samples has
 * another one before it now, and is looked at again as well.
 *
 * Only moments at which there is a sample are judged, second by second: a store
 * may keep no more of the time than that. So nothing is lost of the record when
 * the samples behind it have been deleted.
 */
export async function putRight(store: TelemetryStore, samples: Sample[], { from, to, until = to }: { from: number; to: number; until?: number }): Promise<void> {
  const followed = await statesAmong(samples);
  if (followed.length === 0) return;
  const ids = [...new Set(followed.map((f) => f.meterId))];
  const reach = Math.min(until - to, REACH_MS);
  const [before, after, rows] = await Promise.all([
    store.nearest(followed, "before", from, REACH_MS),
    reach > 0 ? store.nearest(followed, "from", to, reach) : [],
    getDb()
      .select()
      .from(stateChanges)
      .where(and(inArray(stateChanges.meterId, ids), gte(stateChanges.at, new Date(from)), lt(stateChanges.at, new Date(to + Math.max(reach, 0))))),
  ]);
  const byName = new Map(followed.map((f) => [nameOf(f.meterId, f.key), f]));
  for (const r of before) byName.get(nameOf(r.meterId, r.key))!.last = r.value;

  type Row = (typeof rows)[number];
  const second = (ms: number): number => Math.floor(ms / 1000);
  const there = new Map<string, Map<number, Row[]>>();
  for (const r of rows) {
    const name = nameOf(r.meterId, r.metric);
    const seconds = there.get(name) ?? new Map<number, Row[]>();
    there.set(name, seconds);
    seconds.set(second(r.at.getTime()), [...(seconds.get(second(r.at.getTime())) ?? []), r]);
  }

  const looked = new Set<number>();
  const right = new Set<number>();
  const missing: StateChange[] = [];
  const look = (f: Followed, its: Map<number, Row[]> | undefined, at: number, value: number): void => {
    const was = f.last;
    f.last = value;
    if (was === undefined) return; // what was before is not known
    const here = its?.get(second(at)) ?? [];
    for (const r of here) looked.add(r.id);
    if (!isAnother(f.def, was, value)) return;
    const same = here.find((r) => !right.has(r.id) && r.was === was && r.value === value);
    if (same) right.add(same.id);
    else missing.push({ meterId: f.meterId, metric: f.key, at, was, value });
  };
  for (const [name, f] of byName) {
    const its = there.get(name);
    for (const { at, values } of f.samples) if (values[f.key] !== undefined) look(f, its, at, values[f.key]);
  }
  for (const r of after) look(byName.get(nameOf(r.meterId, r.key))!, there.get(nameOf(r.meterId, r.key)), r.at, r.value);

  const wrong = [...looked].filter((id) => !right.has(id));
  for (let i = 0; i < wrong.length; i += ROWS_AT_ONCE) await getDb().delete(stateChanges).where(inArray(stateChanges.id, wrong.slice(i, i + ROWS_AT_ONCE)));
  await putDown(missing);
}
