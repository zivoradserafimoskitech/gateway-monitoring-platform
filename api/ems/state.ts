// What the energy controller has told each device, kept in the database.
//
// A row exists for as long as the platform is responsible for a device's
// setpoint. It answers, after a restart or on another replica, the questions
// that used to be lost with the process: what was the device told, did it get
// there, and does somebody still have to take it back?
import { and, eq, sql } from "drizzle-orm";
import { emsDeviceState } from "@db/schema";
import type { EmsDeviceState } from "@db/schema";
import { getDb } from "../queries/connection";
import type { ControllableMap } from "../control/encode";
import type { ControlSource, SocBlock } from "@contracts/ems";
import { LIMIT_KEY, powerChannel } from "./power";

export type Channel = "power" | "limit";

export interface Want {
  target: number;
  source: ControlSource;
  ref: string | null;
  reason: string | null;
  blocked: SocBlock | null;
}

export type Step =
  | { do: "nothing" }
  /** The device is at rest and nobody needs it: drop the row. */
  | { do: "forget" }
  /** Same setpoint, or no attempt due yet: only record who wants it and why. */
  | { do: "note"; want: Want }
  | { do: "write"; want: Want };

/** A setpoint is written again after this long even if nothing changed: the
 *  device may have been restarted, or changed at its own display. */
const REPEAT_MS = 5 * 60_000;
const REPEAT_AT_REST_MS = 60 * 60_000;
const SAME = 0.01;
const same = (a: number | null, b: number): boolean => a !== null && Math.abs(a - b) < SAME;

/** Nothing new for the device: it has been told this, and has confirmed it. */
export const isRepeat = (row: EmsDeviceState | null, want: Want): boolean => row?.status === "ok" && same(row.applied, want.target);

const noted = (row: EmsDeviceState, want: Want): boolean =>
  same(row.target, want.target) &&
  row.source === want.source &&
  row.ref === want.ref &&
  row.reason === want.reason &&
  row.blocked === want.blocked;

/**
 * What to do with one device, given what is wanted of it (null = nothing).
 * At rest it has no power, or no limit; `atRest` is the value that says so.
 */
export function nextStep(
  row: EmsDeviceState | null,
  wanted: Want | null,
  { atRest, reachable, now }: { atRest: number; reachable: boolean; now: number },
): Step {
  let want = wanted;
  if (!want) {
    if (!row) return { do: "nothing" };
    // Somebody took over by hand: the device stays as they left it.
    if (row.status === "manual") return { do: "forget" };
    if (row.status === "ok" && same(row.applied, atRest)) return { do: "forget" };
    // Otherwise it would keep its last setpoint for good.
    want = { target: atRest, source: "release", ref: null, reason: "nothing needs it any more", blocked: null };
  }
  if (!row || row.status === "manual") return { do: "write", want };
  const changed = !same(row.target, want.target);
  let due: boolean;
  if (row.status === "ok") {
    // Not to a device that is silent: an inverter asleep at night would raise
    // an alarm every evening, and it keeps its setting.
    const age = now - (row.sentAt?.getTime() ?? 0);
    due = changed || (reachable && age >= (same(want.target, atRest) ? REPEAT_AT_REST_MS : REPEAT_MS));
  } else {
    // A device that cannot be reached is not reached more easily with another
    // value. One that was refused may accept a different one at once.
    due = (changed && row.status === "rejected") || now >= (row.nextRetryAt?.getTime() ?? 0);
  }
  if (due) return { do: "write", want };
  return noted(row, want) ? { do: "nothing" } : { do: "note", want };
}

/** Wait before the next attempt. Something that is refused stays refused until
 *  a person changes the profile, so it is tried less often. */
export function retryDelayMs(attempts: number, rejected: boolean, releasing: boolean): number {
  const first = rejected ? 5 * 60_000 : 30_000;
  const most = releasing ? 60 * 60_000 : rejected ? 30 * 60_000 : 5 * 60_000;
  return Math.min(most, first * 2 ** Math.min(attempts - 1, 12));
}

/** How long after an emergency stop zero is written once more, when no write
 *  that had started before the stop can still be under way. */
const STOP_REPEAT_MS = 45_000;

/** Does a stopped device need another write to zero? */
export function stopDue(row: EmsDeviceState, lockedAt: number, now: number): boolean {
  if (row.source !== "stop") return true;
  if (row.status !== "ok") return now >= (row.nextRetryAt?.getTime() ?? 0);
  return now >= lockedAt + STOP_REPEAT_MS && (row.sentAt?.getTime() ?? 0) < lockedAt + STOP_REPEAT_MS;
}

// ─── Storage ─────────────────────────────────────────────────────────────────

export type StateRow = Omit<EmsDeviceState, "updatedAt">;

export async function loadStates(): Promise<EmsDeviceState[]> {
  return getDb().select().from(emsDeviceState);
}

export async function saveState(row: StateRow): Promise<void> {
  const values = { ...row, reason: row.reason?.slice(0, 255) ?? null, ref: row.ref?.slice(0, 80) ?? null, updatedAt: new Date() };
  await getDb().insert(emsDeviceState).values(values).onDuplicateKeyUpdate({ set: values });
}

export async function forgetState(meterId: number, channel: Channel): Promise<void> {
  await getDb()
    .delete(emsDeviceState)
    .where(and(eq(emsDeviceState.meterId, meterId), eq(emsDeviceState.channel, channel)));
}

/** The row after an attempt to write `want`. */
export function afterWrite(
  meterId: number,
  channel: Channel,
  before: EmsDeviceState | null,
  want: Want,
  outcome: { status: "ok" | "failed" | "rejected"; detail: string },
  now: number,
): StateRow {
  const ok = outcome.status === "ok";
  const attempts = ok ? 0 : (before?.attempts ?? 0) + 1;
  const moved = !ok || before?.status === "manual" || !same(before?.applied ?? null, want.target);
  return {
    meterId,
    channel,
    target: want.target,
    // An attempt that failed leaves, as far as anybody knows, the old value.
    applied: ok ? want.target : (before?.applied ?? null),
    source: want.source,
    ref: want.ref,
    reason: ok ? want.reason : outcome.detail,
    blocked: want.blocked,
    status: outcome.status,
    attempts,
    changedAt: ok && !moved ? (before?.changedAt ?? new Date(now)) : new Date(now),
    sentAt: new Date(now),
    nextRetryAt: ok ? null : new Date(now + retryDelayMs(attempts, outcome.status === "rejected", want.source === "release")),
  };
}

export async function recordStop(meterId: number, channel: Channel, confirmed: boolean): Promise<void> {
  const now = new Date();
  await saveState({
    meterId,
    channel,
    target: 0,
    applied: confirmed ? 0 : null,
    source: "stop",
    ref: null,
    reason: confirmed ? null : "not confirmed at zero yet",
    blocked: null,
    status: confirmed ? "ok" : "failed",
    attempts: confirmed ? 0 : 1,
    changedAt: now,
    sentAt: now,
    nextRetryAt: confirmed ? null : now,
  });
}

/**
 * Somebody other than the EMS has written to a device it looks after, so what
 * the EMS last told it no longer holds. Confirmed: it stays as they left it
 * until the EMS needs it again. Not confirmed: nobody knows what it is doing
 * now, and the EMS puts it back to what it wants of it, or to rest.
 */
const takenOver = (confirmed: boolean) => ({
  status: confirmed ? ("manual" as const) : ("failed" as const),
  applied: null,
  nextRetryAt: null,
  changedAt: sql`current_timestamp`,
  updatedAt: sql`current_timestamp`,
});

/** A person has written to one register. */
export async function noteManualWrite(meterId: number, key: string, map: ControllableMap, confirmed: boolean): Promise<void> {
  const channel: Channel | null =
    key === LIMIT_KEY ? "limit" : powerChannel(map)?.writes(0).some((w) => w.key === key) ? "power" : null;
  if (!channel) return;
  await getDb()
    .update(emsDeviceState)
    .set(takenOver(confirmed))
    .where(and(eq(emsDeviceState.meterId, meterId), eq(emsDeviceState.channel, channel)));
}

/** The device was to be brought to rest (api/control/stop.ts). */
export async function recordRest(meterId: number, confirmed: boolean): Promise<void> {
  await getDb().update(emsDeviceState).set(takenOver(confirmed)).where(eq(emsDeviceState.meterId, meterId));
}
