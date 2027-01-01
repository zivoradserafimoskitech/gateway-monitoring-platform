// What is found out about a gateway on the side: how wrong its clock is, and
// which message of it could not be used. Shown on its page.
import { eq } from "drizzle-orm";
import type { Problem } from "@contracts/uplink";
import { gateways } from "@db/schema";
import type { Gateway, Meter } from "@db/schema";
import { getDb } from "../queries/connection";
import { parseJson } from "../queries/json";
import { Clock } from "./clock";

const ONCE_IN_MS = 60_000;
/** A difference that is worth writing down. */
const DIFFERENT_SEC = 5;

const clocks = new Map<number, Clock>();
const written = new Map<string, number>();

/** Not at every message, and never in the way of one. */
function write(gateway: Gateway, what: "clock" | "problem", change: Partial<Gateway>): void {
  const key = `${what} ${gateway.id}`;
  const now = Date.now();
  if (now - (written.get(key) ?? 0) < ONCE_IN_MS) return;
  written.set(key, now);
  getDb()
    .update(gateways)
    .set(change)
    .where(eq(gateways.id, gateway.id))
    .then(
      () => Object.assign(gateway, change),
      (err: unknown) => console.warn(`[ingest] the ${what} of gateway ${gateway.uid} was not noted:`, err instanceof Error ? err.message : err),
    );
}

/** When it was measured, by the platform's clock. `newest`: the latest time in
 *  the message, by the gateway's. */
export function clockOf(gateway: Gateway, newest: number | null, arrived: number): (said: number | null) => number {
  let clock = clocks.get(gateway.id);
  if (!clock) clocks.set(gateway.id, (clock = new Clock(gateway.clockAheadSec === null ? null : -1000 * gateway.clockAheadSec)));
  if (newest !== null) {
    clock.heard(newest, arrived);
    const ahead = clock.behind === null ? null : Math.round(-clock.behind / 1000) + 0;
    const before = gateway.clockAheadSec;
    if (ahead === null || before === null ? ahead !== before : Math.abs(ahead - before) >= DIFFERENT_SEC) write(gateway, "clock", { clockAheadSec: ahead });
  }
  return (said) => clock.at(said, arrived);
}

export const noteProblem = (gateway: Gateway, problem: Problem): void => write(gateway, "problem", { lastProblem: problem });

const HOUR_MS = 3_600_000;

/**
 * The last message that could not be used, if that matters to anybody. Gateways
 * also send messages about themselves, without values: one of those is worth
 * showing when nothing else comes, as it says why. One that a device has sent is
 * shown for as long as more of them come.
 */
export function problemOf(gateway: Gateway, devices: Meter[], now = Date.now()): Problem | null {
  const problem = parseJson<Problem>(gateway.lastProblem);
  if (!problem) return null;
  if (problem.address !== undefined) return now - problem.at < 2 * HOUR_MS ? problem : null;
  const heard = Math.max(0, ...devices.map((m) => m.lastSeenAt?.getTime() ?? 0));
  return heard < problem.at - HOUR_MS ? problem : null;
}
