// §9.4 emergency stop: nothing may command the device any more, and it is
// brought to zero.
//
// The lock is set first. It used to be the other way round, so that the write
// to zero could still get through — but then a controller that had just
// decided on 40 kW wrote it after the zero and before the lock, and the lock
// kept it there. Now the zero is the one thing the lock lets through.
import { eq } from "drizzle-orm";
import { getDb } from "../queries/connection";
import { meters } from "@db/schema";
import type { Meter } from "@db/schema";
import { powerChannel, standstillWrites, LIMIT_KEY } from "../ems/power";
import { recordStop } from "../ems/state";
import { ControlError, controllableForModel, executeAndLog } from "./execute";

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
