// From everything that is configured and measured to what each device should do
// now. Pure: the controller loads and writes (load.ts, controller.ts).
//
// Two kinds of device: a battery has a power setpoint (channel "power",
// arbiter.ts), an inverter has a production limit (channel "limit",
// curtail.ts). The batteries go first, because what they are about to do
// decides how much the inverters have to give up.
import type { EmsDeviceState, EmsSchedule } from "@db/schema";
import { localClock } from "../lib/tz";
import {
  batteryChangeKw,
  decideBatteries,
  type Battery,
  type Decision,
  type GridBalance,
  type LastCommand,
  type Source,
} from "./arbiter";
import { decideCeilings, heldBackKw, type CurtailAsset } from "./curtail";
import type { ActivePlan, Snapshot } from "./load";
import { limitChannel, powerChannel } from "./power";
import type { Channel, Want } from "./state";

/** Is this the schedule's weekday and time? A window past midnight belongs to
 *  the day on which it starts. */
export function scheduleDue(s: Pick<EmsSchedule, "dayOfWeekMask" | "startMin" | "endMin">, dow: number, min: number): boolean {
  const on = (day: number): boolean => ((s.dayOfWeekMask >> day) & 1) === 1;
  if (s.startMin === s.endMin) return on(dow); // 00:00–00:00 = all day
  if (s.startMin < s.endMin) return on(dow) && min >= s.startMin && min < s.endMin;
  return min >= s.startMin ? on(dow) : min < s.endMin && on((dow + 6) % 7);
}

/** kW of the last setpoint that is due; null before the first one. */
export function planKwAt(setpoints: ActivePlan["setpoints"], now: number): number | null {
  let kw: number | null = null;
  let from = -Infinity;
  for (const s of setpoints) {
    const at = Date.parse(s.ts);
    if (at <= now && at >= from) {
      kw = s.kw;
      from = at;
    }
  }
  return kw;
}

export interface SiteGridState {
  siteId: number;
  pccMeterId: number;
  /** kW by which the connection is over a limit now; null = cannot be told. */
  overKw: number | null;
  /** kW of inverter rating held back. */
  curtailKw: number;
  limit: "import" | "export" | null;
}

export interface Plan {
  /** What is wanted of each device that somebody wants something of. */
  wants: Map<string, { meterId: number; channel: Channel; want: Want }>;
  sites: SiteGridState[];
}

export const deviceKey = (meterId: number, channel: Channel): string => `${meterId}:${channel}`;

const lastCommand = (row: EmsDeviceState): LastCommand => ({
  target: row.target,
  // A write that failed has, as far as anybody knows, changed nothing.
  kw: row.status === "ok" ? row.target : (row.applied ?? 0),
  source: row.source as Source,
  ref: row.ref,
  blocked: row.blocked as LastCommand["blocked"],
  changedAt: row.changedAt.getTime(),
});

function batteryOf(s: Snapshot, meterId: number, state: EmsDeviceState | undefined): Battery | null {
  const meter = s.meters.get(meterId);
  if (!meter) return null;
  const profile = s.profiles.get(meter.model);
  const channel = powerChannel(profile?.controllable ?? {});
  const economics = s.economics.get(meterId);
  const most = economics?.maxPowerKw ?? Infinity;
  const readings = s.readings.get(meterId) ?? {};
  const siteId = s.siteOf.get(meterId) ?? null;
  const clock = localClock((siteId !== null ? s.timezones.get(siteId) : undefined) ?? "UTC", new Date(s.now));
  const plan = s.plans.get(meterId);
  const planKw = plan ? planKwAt(plan.setpoints, s.now) : null;
  const schedule = s.schedules.find((x) => x.meterId === meterId && scheduleDue(x, clock.dow, clock.min));
  return {
    meterId,
    minKw: channel ? Math.max(channel.minKw, -most) : 0,
    maxKw: channel ? Math.min(channel.maxKw, most) : 0,
    soc: readings.socPercent?.value ?? null,
    limits: { minSoc: economics?.minSocPct ?? null, maxSoc: economics?.maxSocPct ?? null },
    plan: plan && planKw !== null ? { kw: planKw, source: plan.source, minSoc: plan.minSoc, maxSoc: plan.maxSoc } : null,
    schedule: schedule
      ? { id: schedule.id, mode: schedule.mode, targetKw: schedule.targetKw, targetSoc: schedule.targetSoc }
      : null,
    // After a person's write the last command says nothing about the device.
    last: state && state.status !== "manual" ? lastCommand(state) : null,
    measured: profile?.signKnown ? (readings.batteryPowerKw ?? null) : null,
  };
}

export function decide(s: Snapshot, settleMs: number): Plan {
  const wants: Plan["wants"] = new Map();
  const want = (meterId: number, channel: Channel, w: Want): void => {
    wants.set(deviceKey(meterId, channel), { meterId, channel, want: w });
  };
  const states = new Map(s.states.map((r) => [deviceKey(r.meterId, r.channel as Channel), r]));
  const power = (meterId: number) => s.readings.get(meterId)?.activePowerKw ?? null;
  // An emergency stop takes the device out of every calculation: it is at
  // rest, whatever is configured for it.
  const locked = (meterId: number): boolean => s.meters.get(meterId)?.controlLockedAt != null;

  const batteryIds = new Set([
    ...s.peaks.map((p) => p.bessMeterId),
    ...s.schedules.map((x) => x.meterId),
    ...s.plans.keys(),
    ...s.states.filter((r) => r.channel === "power").map((r) => r.meterId),
  ]);
  const batteries = [...batteryIds]
    .filter((id) => !locked(id))
    .map((id) => batteryOf(s, id, states.get(deviceKey(id, "power"))))
    .filter((b): b is Battery => b !== null);
  const atSite = (siteId: number): Battery[] => batteries.filter((b) => s.siteOf.get(b.meterId) === siteId);

  const grids: GridBalance[] = s.grids.map((g) => ({
    siteId: g.siteId,
    pcc: power(g.pccMeterId),
    maxImportKw: g.maxImportKw,
    maxExportKw: g.maxExportKw,
    deadbandKw: g.deadbandKw,
    batteries: atSite(g.siteId).map((b) => b.meterId),
  }));
  const decisions: Map<number, Decision> = decideBatteries({ batteries, peaks: s.peaks, grids, reading: power, settleMs });
  for (const [meterId, d] of decisions) {
    want(meterId, "power", { target: d.kw, source: d.source, ref: d.ref, reason: d.reason, blocked: d.blocked });
  }

  const sites = s.grids.map((g): SiteGridState => {
    const pcc = power(g.pccMeterId);
    const site = atSite(g.siteId);
    const assets: CurtailAsset[] = [];
    let lastChange = Math.max(0, ...site.map((b) => b.last?.changedAt ?? 0));
    for (const a of s.assets) {
      const meter = s.meters.get(a.meterId);
      if (a.siteId !== g.siteId || !meter || locked(a.meterId)) continue;
      const row = states.get(deviceKey(a.meterId, "limit"));
      if (row) lastChange = Math.max(lastChange, row.changedAt.getTime());
      const channel = limitChannel(s.profiles.get(meter.model)?.controllable ?? {});
      if (!channel) continue; // cannot be told anything; its production is in the grid reading
      const readings = s.readings.get(a.meterId);
      const pct = row?.status === "manual" ? null : (row?.applied ?? null);
      assets.push({
        meterId: a.meterId,
        priority: a.priority,
        ratedKw: a.ratedKw,
        channel,
        output: readings?.activePowerKw ?? null,
        ceiling: row && pct !== null && pct < channel.maxPct ? { pct, changedAt: row.changedAt.getTime() } : null,
        failing: row?.status === "failed" || row?.status === "rejected",
        reachable: readings !== undefined,
      });
    }
    const result = decideCeilings({
      pcc,
      maxExportKw: g.maxExportKw,
      deadbandKw: g.deadbandKw,
      maxStepKw: g.maxStepKw,
      assets,
      batteryChangeKw: batteryChangeKw(site, decisions, settleMs),
      lastChange,
      settleMs,
    });
    for (const [meterId, pct] of result.ceilings) {
      want(meterId, "limit", {
        target: pct,
        source: "grid",
        ref: String(g.siteId),
        reason: result.held === "blind" ? "no recent reading from the grid meter" : `export limit ${g.maxExportKw} kW`,
        blocked: null,
      });
    }
    const overImport = pcc && g.maxImportKw !== null ? Math.max(0, pcc.value - g.maxImportKw) : 0;
    return {
      siteId: g.siteId,
      pccMeterId: g.pccMeterId,
      overKw: pcc === null || (result.held === "waiting" && overImport === 0) ? null : Math.max(result.overKw, overImport),
      curtailKw: heldBackKw(assets, result.ceilings),
      limit: overImport > 0 ? "import" : result.overKw > 0 ? "export" : null,
    };
  });
  return { wants, sites };
}
