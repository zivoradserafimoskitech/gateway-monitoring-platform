// What a device has measured, on its way into the store and past the rules,
// whichever way it came.
import type { Meter } from "@db/schema";
import { faultWatch } from "../alarms/faults";
import { ruleWatch } from "../alarms/rules";
import { valueRejected } from "../lib/observability";
import { getTelemetryWriter } from "../telemetry";
import type { Decoded } from "../telemetry/types";
import { addDerived } from "./derived";
import { profileOf, type Profile } from "./fleet";
import { markMeterSeen } from "./liveness";

/** What is older has been waiting in its gateway. It belongs to the history and
 *  says nothing about now: no alarm is raised or closed because of it. */
const NOW_MS = 2 * 60_000;
const SAID_ONCE_IN_MS = 60_000;

/**
 * Keep it, with what follows from it by the formulas of the profile: that waits
 * for nothing, and nothing that goes wrong elsewhere gets in its way. `at`: when
 * it was measured, epoch ms. Returns the values if they are about now.
 */
export function keep(device: Meter, profile: Profile | undefined, { values, rejected }: Decoded, at: number, raw?: unknown): Decoded["values"] | null {
  if (profile) {
    addDerived({ values, rejected }, profile.derived);
    for (const key of profile.helpers) {
      delete values[key];
      delete rejected[key];
    }
  }
  const refused = Object.keys(rejected);
  if (refused.length + Object.keys(values).length === 0) return null;
  const states = Object.keys(profile?.states ?? {}).filter((key) => key in values);
  getTelemetryWriter().push({
    meterId: device.id,
    ts: new Date(at),
    values,
    ...(refused.length > 0 ? { rejected } : {}),
    ...(states.length > 0 ? { states } : {}),
    raw,
  });
  for (const key of refused) valueRejected(key);
  if (Date.now() - at > NOW_MS) return null;
  markMeterSeen(device.id, at);
  return values;
}

let saidAt = 0;

/** Is an alarm to be raised because of them, or is one over? Never throws. */
export async function judge(device: Meter, profile: Profile | undefined, values: Decoded["values"], at: number): Promise<void> {
  const failed = [ruleWatch.check(device, values, { quantities: profile?.quantities, at }), faultWatch.check(device, profile, values, at)];
  for (const done of await Promise.allSettled(failed)) {
    // The next value is judged again. With the database away, every one fails.
    if (done.status === "fulfilled" || Date.now() - saidAt < SAID_ONCE_IN_MS) continue;
    saidAt = Date.now();
    console.error(`[alarms] the values of ${device.name} were not checked:`, done.reason instanceof Error ? done.reason.message : done.reason);
  }
}

/** Both. Whoever goes on reading devices does not wait for it. */
export async function takeIn(device: Meter, decoded: Decoded, at: number, raw?: unknown): Promise<void> {
  const profile = await profileOf(device.model);
  const values = keep(device, profile, decoded, at, raw);
  if (values) await judge(device, profile, values, at);
}
