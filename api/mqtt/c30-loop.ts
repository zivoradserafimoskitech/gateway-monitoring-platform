// The part of the C30 bus that nobody's request sets in motion: polling every
// device at its interval, giving up on answers that do not come, and storing
// samples that ended that way.
//
// One replica does it (lease "c30-bus"). Sending a setpoint does not depend on
// it: whoever has one puts it in the queue and sends it.
import { and, desc, eq } from "drizzle-orm";
import { c30Requests } from "@db/schema";
import type { Meter } from "@db/schema";
import { getDb } from "../queries/connection";
import { hasLease } from "../lib/leader";
import { guarded } from "../lib/error-reporting";
import { buildBlocks, busAddress, mapForUnit, nothingToRead } from "../modbus";
import { nextBackoffMs } from "../poller/backoff";
import { fleet, profileOf } from "../ingest/fleet";
import { storeC30Sample } from "./c30-frames";
import { busyGateways, endedBatches, enqueue, forgetOldRequests, pump, type NewRequest, type RequestKind } from "./c30-bus";

const TICK_MS = 2_000;
const LEASE_MS = 20_000;
const CLEANUP_MS = 60_000;
/** A device whose profile does not say where anything is: so rarely is it said. */
const NOTHING_TO_READ_MS = 5 * 60_000;

interface PollState {
  nextAt: number;
  backoffMs: number;
}
const states = new Map<number, PollState>();
let cleanedAt = 0;
let polledSince: number | null = null;

/** Since when this replica asks the devices; null = another one does. */
export const busPolledSince = (): number | null => polledSince;

/** One request per block of the device's register map; none when its profile
 *  does not say where anything is. */
export async function readRequests(meter: Meter, kind: RequestKind): Promise<NewRequest[]> {
  const registers = (await profileOf(meter.model))?.registers ?? [];
  return buildBlocks(mapForUnit(registers, meter)).map((b) => ({
    gatewayId: meter.gatewayId,
    meterId: meter.id,
    kind,
    slave: busAddress(meter),
    fc: b.functionCode,
    start: b.start,
    quantity: b.words,
  }));
}

const intervalMs = (m: Meter): number => Math.max(5, m.pollIntervalSec || 60) * 1000;

/** A module that reads its bus and reports by itself needs no polling. */
export const reportsByItself = (m: Meter, now: number): boolean =>
  m.selfReportedAt !== null && now - m.selfReportedAt.getTime() < 2.5 * intervalMs(m) + 60_000;

async function pollDue(now: number): Promise<void> {
  const { gateways, devices } = await fleet();
  const transparent = new Set([...gateways.values()].filter((g) => g.transport === "transparent").map((g) => g.id));
  for (const id of states.keys()) if (!devices.has(id)) states.delete(id);
  for (const m of devices.values()) {
    if (!transparent.has(m.gatewayId)) continue;
    let state = states.get(m.id);
    if (!state) {
      // Spread the first round, as after a restart everything is due at once.
      state = { nextAt: now + (m.id % 10) * 500, backoffMs: 0 };
      states.set(m.id, state);
    }
    if (now < state.nextAt) continue;
    state.nextAt = now + intervalMs(m);
    if (reportsByItself(m, now)) continue;
    const [last] = await getDb()
      .select({ status: c30Requests.status })
      .from(c30Requests)
      .where(and(eq(c30Requests.meterId, m.id), eq(c30Requests.kind, "poll")))
      .orderBy(desc(c30Requests.id))
      .limit(1);
    if (last?.status === "queued" || last?.status === "sent") {
      state.nextAt = now + 5_000; // the bus is slower than its schedule
      continue;
    }
    const silent = last?.status === "timeout" || last?.status === "failed";
    state.backoffMs = silent ? nextBackoffMs(state.backoffMs) : 0;
    state.nextAt = now + Math.max(intervalMs(m), state.backoffMs);
    try {
      const requests = await readRequests(m, "poll");
      if (requests.length === 0) {
        state.nextAt = now + NOTHING_TO_READ_MS;
        throw new Error(nothingToRead(m.model));
      }
      await enqueue(requests, { batch: true });
    } catch (err) {
      console.error(`[c30] ${m.name} was not polled:`, err instanceof Error ? err.message : err);
    }
  }
}

let running = false;

/** One round; exported for tests. */
export async function c30Tick(now = Date.now()): Promise<void> {
  if (running) return;
  running = true;
  try {
    if (!(await hasLease("c30-bus", LEASE_MS))) {
      states.clear();
      polledSince = null;
      return;
    }
    polledSince ??= now;
    if (process.env.C30_POLL !== "0") await pollDue(now);
    await Promise.all((await busyGateways()).map(pump));
    for (const batch of await endedBatches()) await storeC30Sample(batch);
    if (now - cleanedAt > CLEANUP_MS) {
      cleanedAt = now;
      await forgetOldRequests();
    }
  } finally {
    running = false;
  }
}

let timer: NodeJS.Timeout | null = null;

export function startC30Loop(): void {
  if (timer) return;
  const tick = guarded("c30-bus", () => c30Tick());
  timer = setInterval(() => void tick(), TICK_MS);
  timer.unref();
}
