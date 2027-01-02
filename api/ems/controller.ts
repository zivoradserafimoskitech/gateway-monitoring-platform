// The energy controller: every EMS_TICK_S seconds it decides what each battery
// and each limited inverter should do now, and sees to it that they do.
//
//   load.ts     reads the settings, the device states and the measurements
//   decide.ts   says what is wanted of each device: the grid connection limit
//               goes before peak shaving, that before the active plan, that
//               before the schedules; limits on the state of charge hold for
//               all of them
//   state.ts    compares that with what the device was told and confirmed
//   here        the difference is written, through the same path as a command
//               from a person (api/control/execute.ts)
//
// A device that nobody wants any more — the schedule has ended, the peak is
// over, the setting was deleted — is brought back to rest: 0 kW for a battery,
// no limit for an inverter. What was told to whom is kept in the database, so
// that holds after a restart and on another replica as well.
//
// One replica controls at a time (lease "ems-controller").
import { and, eq } from "drizzle-orm";
import { gridAlarmText, readable, setpointAlarmText } from "@contracts/alarm-texts";
import { modelName } from "@contracts/profiles";
import { alarms, gridLimits } from "@db/schema";
import type { EmsDeviceState, Meter } from "@db/schema";
import { closeAlarms, openAlarm } from "../alarms/system";
import { ControlError, executeAndLog, executeControl } from "../control/execute";
import { underStop } from "../control/stop";
import { guarded } from "../lib/error-reporting";
import { withLease } from "../lib/leader";
import { getDb } from "../queries/connection";
import { decide, deviceKey, type SiteGridState } from "./decide";
import { loadSnapshot, type Snapshot } from "./load";
import { limitChannel, powerChannel, LIMIT_KEY, type RegisterWrite } from "./power";
import { afterWrite, forgetState, isRepeat, nextStep, saveState, stopDue, type Channel, type Want } from "./state";
import { effectiveIntervalMs, validateWatchdog, watchdogDue, type WatchdogConfig } from "./watchdog";

const TICK_S = parseInt(process.env.EMS_TICK_S || "30", 10);
/** How long after a setpoint has changed a meter shows its whole effect. */
const SETTLE_MS = Math.max(0, Number(process.env.EMS_SETTLE_S ?? "") || 10) * 1000;
/** No write starts later than this after the round began: by the time the last
 *  one ends, another replica may have taken over. */
const WRITE_WITHIN_MS = 60_000;
const LEASE_MS = Math.max(120_000, 3 * TICK_S * 1000);
/** Devices written to at the same time. */
const PARALLEL = 16;
/** Failed attempts in a row after which people are told. */
const ALARM_AFTER = 3;
/** How long a connection may be over its limit before people are told. */
const OVER_LIMIT_MS = 3 * 60_000;

interface Job {
  meter: Meter;
  channel: Channel;
  row: EmsDeviceState | null;
  want: Want;
  /** null: its profile does not say how. */
  writes: RegisterWrite[] | null;
  reachable: boolean;
}

/** What has to be written, and what only has to be remembered. */
function planJobs(s: Snapshot, wants: ReturnType<typeof decide>["wants"]): { jobs: Job[]; notes: Promise<void>[] } {
  const jobs: Job[] = [];
  const notes: Promise<void>[] = [];
  const rows = new Map(s.states.map((r) => [deviceKey(r.meterId, r.channel as Channel), r]));
  for (const key of new Set([...rows.keys(), ...wants.keys()])) {
    const row = rows.get(key) ?? null;
    const { meterId, channel } = (wants.get(key) ?? row) as { meterId: number; channel: Channel };
    const meter = s.meters.get(meterId);
    if (!meter) {
      notes.push(forgetState(meterId, channel)); // deleted
      continue;
    }
    const map = s.profiles.get(meter.model)?.controllable ?? {};
    const limit = limitChannel(map);
    const reachable = s.readings.has(meterId);
    const writesFor = (target: number): RegisterWrite[] | null =>
      channel === "power" ? (powerChannel(map)?.writes(target) ?? null) : limit && [{ key: LIMIT_KEY, value: target }];

    if (meter.controlLockedAt) {
      // Stopped by a person. Only what is not certainly at zero is written to.
      // (One that is being let go is brought to rest by whoever does it, and
      // for an inverter that is no limit, not zero.)
      if (row && underStop(meter) && stopDue(row, meter.controlLockedAt.getTime(), s.now)) {
        const want: Want = { target: 0, source: "stop", ref: null, reason: null, blocked: null };
        jobs.push({ meter, channel, row, want, writes: writesFor(0), reachable });
      }
      continue;
    }
    const atRest = channel === "power" ? 0 : (limit?.maxPct ?? 100);
    const step = nextStep(row, wants.get(key)?.want ?? null, { atRest, reachable, now: s.now });
    if (step.do === "write") jobs.push({ meter, channel, row, want: step.want, writes: writesFor(step.want.target), reachable });
    else if (step.do === "forget") notes.push(forgetState(meterId, channel).then(() => settled(meterId)));
    else if (step.do === "note" && row) notes.push(saveState({ ...row, ...step.want }));
  }
  return { jobs, notes };
}

const settled = async (meterId: number): Promise<void> => void (await closeAlarms(and(eq(alarms.metric, "emsControlFailed"), eq(alarms.meterId, meterId))));

/** Bring one device to its target and record how that went. */
async function perform({ meter, channel, row, want, writes, reachable }: Job): Promise<void> {
  const origin = want.ref !== null && want.source !== "release" ? `${want.source}:${want.ref}` : want.source;
  let outcome: { status: "ok" | "failed" | "rejected"; detail: string } = { status: "ok", detail: "" };
  if (!writes) outcome = { status: "rejected", detail: `the profile of ${modelName(meter.model)} does not say which register sets its power` };
  for (const w of writes ?? []) {
    try {
      const res = await executeAndLog(meter, w.key, w.value, null, { origin, stopping: want.source === "stop", again: isRepeat(row, want) });
      if (res.status !== "ok") outcome = { status: "failed", detail: res.detail };
    } catch (err) {
      const detail = err instanceof Error ? err.message : String(err);
      outcome = { status: err instanceof ControlError ? "rejected" : "failed", detail };
    }
    if (outcome.status !== "ok") break; // the registers of one device are written in order
  }
  const now = Date.now();
  const after = afterWrite(meter.id, channel, row, want, outcome, now);
  const unit = channel === "power" ? "kW" : "%";
  const why = `${origin}${want.reason ? ` (${want.reason})` : ""}`;
  if (outcome.status === "ok") {
    console.log(`[ems] ${meter.name}: ${want.target} ${unit} — ${why}`);
    if (want.source === "release") await forgetState(meter.id, channel);
    else await saveState(after);
    if (row && row.attempts > 0) await settled(meter.id);
    return;
  }
  console.error(`[ems] ${meter.name}: ${want.target} ${unit} — ${why} failed, attempt ${after.attempts}: ${outcome.detail}`);
  await saveState(after);
  // An inverter that cannot be reached is asleep or offline, which has an
  // alarm of its own. A battery may be running on.
  if (after.attempts >= ALARM_AFTER && (channel === "power" || want.source === "stop" || reachable)) {
    await openAlarm({
      metric: "emsControlFailed",
      meterId: meter.id,
      severity: "critical",
      message: setpointAlarmText(meter.name, readable(want.target, unit), want.source, outcome.detail),
    });
  }
}

/** Devices behind one connection or gateway take turns; the rest is parallel. */
async function performAll(jobs: Job[], until: number): Promise<void> {
  const groups = new Map<string, Job[]>();
  for (const job of jobs) {
    const { host, port, gatewayId } = job.meter;
    const key = host ? `${host}:${port ?? 502}` : `gateway ${gatewayId}`;
    groups.set(key, [...(groups.get(key) ?? []), job]);
  }
  const queue = [...groups.values()];
  const worker = async (): Promise<void> => {
    for (let group = queue.shift(); group; group = queue.shift()) {
      for (const job of group) {
        if (Date.now() > until) return; // the next round starts with these
        try {
          await perform(job);
        } catch (err) {
          console.error(`[ems] ${job.meter.name}:`, err);
        }
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(PARALLEL, queue.length) }, worker));
}

const overSince = new Map<number, number>();

async function reportSites(s: Snapshot, sites: SiteGridState[]): Promise<void> {
  for (const site of sites) {
    const limit = s.grids.find((g) => g.siteId === site.siteId)!;
    if (Math.abs(limit.curtailKw - site.curtailKw) >= 0.05) {
      await getDb().update(gridLimits).set({ curtailKw: site.curtailKw }).where(eq(gridLimits.id, limit.id));
    }
    if (site.overKw === null) continue; // cannot be told now
    if (site.overKw < 1) {
      if (overSince.delete(site.siteId) || s.now - startedAt < 10 * 60_000) {
        await closeAlarms(and(eq(alarms.metric, "gridLimitExceeded"), eq(alarms.meterId, site.pccMeterId)));
      }
      continue;
    }
    const since = overSince.get(site.siteId) ?? s.now;
    overSince.set(site.siteId, since);
    if (s.now - since < OVER_LIMIT_MS) continue;
    const max = site.limit === "import" ? limit.maxImportKw : limit.maxExportKw;
    await openAlarm({
      metric: "gridLimitExceeded",
      meterId: site.pccMeterId,
      severity: "critical",
      threshold: max,
      value: (max ?? 0) + site.overKw,
      message: gridAlarmText(site.limit!, site.overKw, max ?? 0, (s.now - since) / 1000),
    });
  }
}

const startedAt = Date.now();
/** Devices under control since the last round, for the watchdog refresh. */
let controlled: { at: number; devices: Array<{ meter: Meter; config: WatchdogConfig }> } = { at: 0, devices: [] };

/** One round. Exported for tests. */
export async function emsTick(): Promise<void> {
  const now = Date.now();
  const snapshot = await loadSnapshot(now);
  const { wants, sites } = decide(snapshot, SETTLE_MS);
  controlled = { at: now, devices: watchedDevices(snapshot, wants) };
  const { jobs, notes } = planJobs(snapshot, wants);
  await Promise.all([performAll(jobs, now + WRITE_WITHIN_MS), reportSites(snapshot, sites), ...notes]);
}

// ─── Setpoint deadman ────────────────────────────────────────────────────────
// While a device is under control, its vendor watchdog register is refreshed,
// so that a device which loses the platform falls back to its own safe state
// instead of holding the last setpoint for good. Only for profiles that
// declare a watchdog. On its own timer: a device may want to hear from us
// every few seconds, far more often than there is something to decide.
const WATCHDOG_TICK_MS = 2_000;
const lastRefresh = new Map<number, number>();
const complained = new Set<string>();

function watchedDevices(s: Snapshot, wants: ReturnType<typeof decide>["wants"]): typeof controlled.devices {
  const devices: typeof controlled.devices = [];
  for (const meterId of new Set([...wants.values()].map((w) => w.meterId))) {
    const meter = s.meters.get(meterId);
    const profile = meter && s.profiles.get(meter.model);
    if (!meter || !profile?.watchdog || meter.controlLockedAt) continue;
    const problem = validateWatchdog(profile.watchdog, profile.controllable);
    if (!problem) devices.push({ meter, config: profile.watchdog as WatchdogConfig });
    else if (!complained.has(meter.model)) {
      complained.add(meter.model);
      console.error(`[ems] watchdog config for ${modelName(meter.model)} is unusable: ${problem}`);
    }
  }
  return devices;
}

/** Exported for tests. */
export async function refreshWatchdogs(now = Date.now()): Promise<number> {
  // Rounds have stopped — another replica controls, or this one is stuck. The
  // devices must notice, which is the whole point.
  if (now - controlled.at > 2 * TICK_S * 1000 + WRITE_WITHIN_MS) return 0;
  const due = controlled.devices.filter(({ meter, config }) =>
    watchdogDue(lastRefresh.get(meter.id) ?? null, now, effectiveIntervalMs(config)),
  );
  const done = await Promise.all(
    due.map(async ({ meter, config }) => {
      lastRefresh.set(meter.id, now); // an attempt: the next one is an interval away
      try {
        // Not executeAndLog: the safety chain applies, but a refresh every few
        // seconds must not bury the record of commands.
        const res = await executeControl(meter, config.key, config.value);
        if (res.status === "ok") return true;
        console.error(`[ems] watchdog refresh failed for ${meter.name}: ${res.detail}`);
      } catch (err) {
        console.error(`[ems] watchdog refresh failed for ${meter.name}:`, err instanceof Error ? err.message : err);
      }
      return false;
    }),
  );
  return done.filter(Boolean).length;
}

let timer: NodeJS.Timeout | null = null;

/** Skip a round, or a refresh, while the previous one is still going on. */
function oneAtATime(fn: () => Promise<unknown>): () => Promise<void> {
  let running = false;
  return async () => {
    if (running) return;
    running = true;
    try {
      await fn();
    } finally {
      running = false;
    }
  };
}

export function startEmsLoop(): void {
  if (timer) return;
  if (TICK_S <= 0) {
    console.log("[ems] disabled via EMS_TICK_S<=0");
    return;
  }
  // guarded() reports a failed round and never rethrows.
  const tick = guarded("ems-tick", () => withLease("ems-controller", emsTick, { ttlMs: LEASE_MS }));
  const watchdog = guarded("ems-watchdog", oneAtATime(() => refreshWatchdogs()));
  timer = setInterval(() => void tick(), TICK_S * 1000);
  timer.unref();
  setInterval(() => void watchdog(), WATCHDOG_TICK_MS).unref();
  void tick();
  console.log(`[ems] controller started (every ${TICK_S} s)`);
}
