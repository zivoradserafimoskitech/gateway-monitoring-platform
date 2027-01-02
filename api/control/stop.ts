// §9.4 emergency stop: nothing may command the device any more, and it is
// brought to zero.
//
// The lock is set first. It used to be the other way round, so that the write
// to zero could still get through — but then a controller that had just
// decided on 40 kW wrote it after the zero and before the lock, and the lock
// kept it there. Now the zero is the one thing the lock lets through.
import { and, desc, eq, inArray, isNotNull, isNull, or } from "drizzle-orm";
import { TRPCError } from "@trpc/server";
import { getDb } from "../queries/connection";
import { commands, meters } from "@db/schema";
import type { Meter } from "@db/schema";
import { limitChannel, powerChannel, standstillWrites, LIMIT_KEY, type RegisterWrite } from "../ems/power";
import { recordRest, recordStop } from "../ems/state";
import { ControlError, controllableForModel, executeAndLog, LETTING_GO, put, rowFor, type ControllableMap } from "./execute";

export interface StopResult {
  /** Every setpoint that sets power has been confirmed at zero. */
  stopped: boolean;
  /** What happened, for the person who pressed the button. */
  detail: string;
}

export async function emergencyStop(meter: Meter, userId: number | null, reason: string | null): Promise<StopResult> {
  await getDb()
    .update(meters)
    .set({ controlLockedAt: new Date(), controlLockedBy: userId, controlLockReason: reason })
    .where(eq(meters.id, meter.id));
  // The device comes first: it is brought to zero also when this cannot be
  // written down.
  const id = await put({ ...rowFor(meter, "stop", userId), reason }).catch(() => null);
  const res = await bringToZero(meter, userId);
  if (id !== null) {
    await getDb()
      .update(commands)
      .set({ status: res.stopped ? "ok" : "failed", result: res.detail.slice(0, 500), respondedAt: new Date() })
      .where(eq(commands.id, id));
  }
  return res;
}

async function bringToZero(meter: Meter, userId: number | null): Promise<StopResult> {
  const map = await controllableForModel(meter.model);
  const writes = standstillWrites(map);
  if (writes.length === 0) return { stopped: false, detail: "the profile has no setpoint that could be set to zero" };
  const failed: string[] = [];
  for (const w of writes) {
    try {
      const res = await executeAndLog(meter, w.key, w.value, userId, { origin: "stop", stopping: true });
      if (res.status !== "ok") failed.push(`${w.key}: ${res.detail}`);
    } catch (err) {
      failed.push(`${w.key}: ${err instanceof ControlError || err instanceof Error ? err.message : String(err)}`);
    }
  }
  // The EMS goes on trying what was not confirmed (api/ems/controller.ts), and
  // knows from these rows what to release once the stop is lifted.
  const ok = failed.length === 0;
  const channels = [...(powerChannel(map) ? (["power"] as const) : []), ...(map[LIMIT_KEY] ? (["limit"] as const) : [])];
  for (const channel of channels) await recordStop(meter.id, channel, ok);
  return {
    stopped: ok,
    detail: ok ? writes.map((w) => `${w.key} → 0`).join(", ") : `NOT confirmed at zero — ${failed.join("; ")}`,
  };
}

export async function releaseStop(meter: Meter, userId: number | null): Promise<void> {
  const [res] = await getDb()
    .update(meters)
    .set({ controlLockedAt: null, controlLockedBy: null, controlLockReason: null })
    .where(and(eq(meters.id, meter.id), isNotNull(meters.controlLockedAt)));
  if (res.affectedRows > 0) await put({ ...rowFor(meter, "release", userId), status: "ok" });
}

/** Which of these registers does not hold, as far as the platform knows, the
 *  value it should. One that nobody has written to is somebody else's business. */
async function leftOtherwise(meterId: number, wanted: RegisterWrite[]): Promise<RegisterWrite[]> {
  const left: RegisterWrite[] = [];
  for (const w of wanted) {
    const [last] = await getDb()
      .select({ value: commands.controlValue, status: commands.status })
      .from(commands)
      .where(and(eq(commands.meterId, meterId), eq(commands.controlKey, w.key)))
      .orderBy(desc(commands.id))
      .limit(1);
    if (last && !(last.status === "ok" && last.value === w.value)) left.push(w);
  }
  return left;
}

/** No power, and no limit. */
function restWrites(map: ControllableMap): RegisterWrite[] {
  const limit = limitChannel(map);
  return [...(powerChannel(map)?.writes(0) ?? []), ...(limit ? [{ key: LIMIT_KEY, value: limit.maxPct }] : [])];
}

/**
 * Brings the devices that the platform has set going back to rest, and locks
 * them, so that nothing sets them going again. The lock stays. Returns what was
 * not confirmed.
 */
export async function bringToRest(devices: Meter[], userId: number | null): Promise<string[]> {
  const failed: string[] = [];
  await Promise.all(
    devices.map(async (meter) => {
      const writes = await leftOtherwise(meter.id, restWrites(await controllableForModel(meter.model)));
      if (writes.length === 0) return;
      // Not over an emergency stop, which may have been pressed just now.
      await getDb()
        .update(meters)
        .set({ controlLockedAt: new Date(), controlLockedBy: userId, controlLockReason: LETTING_GO })
        .where(and(eq(meters.id, meter.id), or(isNull(meters.controlLockedAt), eq(meters.controlLockReason, LETTING_GO))));
      const problems: string[] = [];
      for (const w of writes) {
        try {
          const res = await executeAndLog(meter, w.key, w.value, userId, { origin: "release", lettingGo: true });
          if (res.status !== "ok") problems.push(`${meter.name} (${res.detail})`);
        } catch (err) {
          problems.push(`${meter.name} (${err instanceof Error ? err.message : String(err)})`);
        }
      }
      await recordRest(meter.id, problems.length === 0);
      failed.push(...problems);
    }),
  );
  return failed;
}

/** Stopped by a person, not by us. */
export const underStop = (meter: Meter): boolean => meter.controlLockedAt !== null && meter.controlLockReason !== LETTING_GO;

/** Devices under an emergency stop that have not confirmed the zero. */
async function notStopped(devices: Meter[]): Promise<string[]> {
  const left = await Promise.all(
    devices.map(async (d) => (await leftOtherwise(d.id, standstillWrites(await controllableForModel(d.model)))).length > 0),
  );
  return devices.filter((_, i) => left[i]).map((d) => `${d.name} (its emergency stop was not confirmed)`);
}

/**
 * For every change after which the platform cannot command these devices the
 * way it did: they are deleted, their address or their profile changes, or the
 * profile stops allowing it. A battery that was told to discharge would go on
 * doing so with nobody left to stop it, so it is brought to rest first, and
 * stays there until the change is made. One under an emergency stop is not
 * touched, and remains stopped.
 */
export async function withDevicesAtRest<T>(
  devices: Meter[],
  { userId, force = false }: { userId: number | null; /** Also when a device did not confirm it. */ force?: boolean },
  change: () => Promise<T>,
): Promise<T> {
  const running = devices.filter((d) => !underStop(d));
  try {
    const unconfirmed = [...(await bringToRest(running, userId)), ...(await notStopped(devices.filter(underStop)))];
    if (unconfirmed.length > 0 && !force) {
      throw new TRPCError({
        code: "PRECONDITION_FAILED",
        message: `Not confirmed at rest: ${unconfirmed.join("; ")}. A device that is still running could no longer be stopped from here.`,
      });
    }
    return await change();
  } finally {
    const ids = running.map((d) => d.id);
    if (ids.length > 0) {
      await getDb()
        .update(meters)
        .set({ controlLockedAt: null, controlLockedBy: null, controlLockReason: null })
        .where(and(inArray(meters.id, ids), eq(meters.controlLockReason, LETTING_GO)));
    }
  }
}
