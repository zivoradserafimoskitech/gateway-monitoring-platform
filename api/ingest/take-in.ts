// What a device has measured, on its way into the store and past the rules,
// whichever way it came.
import type { Meter } from "@db/schema";
import { ruleWatch } from "../alarms/rules";
import { valueRejected } from "../lib/observability";
import { getTelemetryWriter } from "../telemetry";
import type { Decoded } from "../telemetry/types";
import { profileOf } from "./fleet";
import { markMeterSeen } from "./liveness";

/** What is older has been waiting in its gateway. It belongs to the history and
 *  says nothing about now: no alarm is raised or closed because of it. */
const NOW_MS = 2 * 60_000;
const SAID_ONCE_IN_MS = 60_000;

/** Keep it: that waits for nothing, and nothing that goes wrong elsewhere gets
 *  in its way. `at`: when it was measured, epoch ms. Returns whether it is about
 *  now. */
export function keep(device: Meter, { values, rejected }: Decoded, at: number, raw?: unknown): boolean {
  const refused = Object.keys(rejected);
  if (refused.length + Object.keys(values).length === 0) return false;
  getTelemetryWriter().push({ meterId: device.id, ts: new Date(at), values, ...(refused.length > 0 ? { rejected } : {}), raw });
  for (const key of refused) valueRejected(key);
  if (Date.now() - at > NOW_MS) return false;
  markMeterSeen(device.id, at);
  return true;
}

let saidAt = 0;

/** Is an alarm to be raised because of it, or is one over? Never throws. */
export async function judge(device: Meter, values: Decoded["values"]): Promise<void> {
  try {
    await ruleWatch.check(device, values, (await profileOf(device.model))?.registers);
  } catch (err) {
    // The next value is judged again. With the database away, every one fails.
    if (Date.now() - saidAt < SAID_ONCE_IN_MS) return;
    saidAt = Date.now();
    console.error(`[alarms] the values of ${device.name} were not checked:`, err instanceof Error ? err.message : err);
  }
}

/** Both. Whoever goes on reading devices does not wait for it. */
export async function takeIn(device: Meter, decoded: Decoded, at: number, raw?: unknown): Promise<void> {
  if (keep(device, decoded, at, raw)) await judge(device, decoded.values);
}
