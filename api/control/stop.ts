// §9.4 emergency stop: nothing may command the device any more, and it is
// brought to zero.
//
// The lock is set first. It used to be the other way round, so that the write
// to zero could still get through — but then a controller that had just
// decided on 40 kW wrote it after the zero and before the lock, and the lock
// kept it there. Now the zero is the one thing the lock lets through.
import { and, desc, eq, inArray, isNull, or } from "drizzle-orm";
import { getDb } from "../queries/connection";
import { commands, meters } from "@db/schema";
import type { Meter } from "@db/schema";
import { limitChannel, powerChannel, standstillWrites, LIMIT_KEY, type RegisterWrite } from "../ems/power";
import { recordStop } from "../ems/state";
import { ControlError, controllableForModel, executeAndLog, REMOVING, type ControllableMap } from "./execute";

export { REMOVING };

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

export async function releaseStop(meterId: number): Promise<void> {
  await getDb()
    .update(meters)
    .set({ controlLockedAt: null, controlLockedBy: null, controlLockReason: null })
    .where(eq(meters.id, meterId));
}

/** The registers in which the platform has left something other than rest. */
async function notAtRest(meterId: number, map: ControllableMap): Promise<RegisterWrite[]> {
  const limit = limitChannel(map);
  const rest = [...(powerChannel(map)?.writes(0) ?? []), ...(limit ? [{ key: LIMIT_KEY, value: limit.maxPct }] : [])];
  const left: RegisterWrite[] = [];
  for (const w of rest) {
    // A register nobody has written to is somebody else's business.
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

/**
 * Before devices are deleted: a battery that was told to discharge would go on
 * doing it with nobody left to stop it. Each one that the platform has set
 * going is locked, so that nothing sets it going again, and brought back to no
 * power and no limit. Returns what was not confirmed. The lock stays.
 */
export async function bringToRest(devices: Meter[], userId: number | null): Promise<string[]> {
  const failed: string[] = [];
  await Promise.all(
    devices.map(async (meter) => {
      const writes = await notAtRest(meter.id, await controllableForModel(meter.model));
      if (writes.length === 0) return;
      // Not over an emergency stop, which may have been pressed just now.
      await getDb()
        .update(meters)
        .set({ controlLockedAt: new Date(), controlLockedBy: userId, controlLockReason: REMOVING })
        .where(and(eq(meters.id, meter.id), or(isNull(meters.controlLockedAt), eq(meters.controlLockReason, REMOVING))));
      for (const w of writes) {
        try {
          const res = await executeAndLog(meter, w.key, w.value, userId, { removing: true });
          if (res.status !== "ok") failed.push(`${meter.name} (${res.detail})`);
        } catch (err) {
          failed.push(`${meter.name} (${err instanceof Error ? err.message : String(err)})`);
        }
      }
    }),
  );
  return failed;
}

/** They are not deleted after all. */
export async function keepAfterAll(ids: number[]): Promise<void> {
  await getDb()
    .update(meters)
    .set({ controlLockedAt: null, controlLockedBy: null, controlLockReason: null })
    .where(and(inArray(meters.id, ids), eq(meters.controlLockReason, REMOVING)));
}
