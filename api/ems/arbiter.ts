// What each battery should do now, when several strategies have an opinion.
//
// A meter reads the load minus what the batteries behind it deliver. From the
// reading and what the batteries were told, the load is known; from the load,
// what the meter would read for any other setting. Every strategy works on
// that one balance, in this order:
//
//   1. The base: the active plan, else the schedule whose window it is, else
//      rest.
//   2. Peak shaving raises it — more discharge, or less charging — as far as
//      its meter needs.
//   3. The grid connection limit takes back what would cross it.
//
// Limits on the state of charge hold in every step, for every strategy, and an
// unknown state of charge counts as outside them.
//
// Pure: the controller reads and writes, this decides. Tested as a closed loop
// against a simulated site (arbiter.test.ts).
import type { Reading } from "../telemetry/types";

export type Source = "grid" | "peak" | "plan" | "schedule" | "release" | "stop";
export type Blocked = "low" | "high" | "unknown";

export interface SocLimits {
  minSoc: number | null;
  maxSoc: number | null;
}
const NO_LIMITS: SocLimits = { minSoc: null, maxSoc: null };

export interface Decision {
  /** Positive = discharge. */
  kw: number;
  source: Source;
  /** The plan's source, or the id of the schedule, peak or grid setting. */
  ref: string | null;
  reason: string | null;
  /** Kept at rest by a limit on the state of charge. */
  blocked: Blocked | null;
}

/** What the battery was last told, from ems_device_state. */
export interface LastCommand {
  /** What the platform wanted of it. */
  target: number;
  /** What it is known to have taken over: the same, unless the write failed. */
  kw: number;
  source: Source;
  ref: string | null;
  blocked: Blocked | null;
  /** When it last changed, or may have, epoch ms. */
  changedAt: number;
}

export interface Battery {
  meterId: number;
  /** What the registers and the owner allow; minKw ≤ 0 ≤ maxKw. */
  minKw: number;
  maxKw: number;
  /** Percent; null when there is no recent reading. */
  soc: number | null;
  /** The battery's own limits, whoever commands it. */
  limits: SocLimits;
  plan: ({ kw: number; source: string } & SocLimits) | null;
  schedule: {
    id: number;
    mode: "charge" | "discharge" | "idle";
    /** null = as much as the battery can. */
    targetKw: number | null;
    /** Where charging, or discharging, is to stop. */
    targetSoc: number | null;
  } | null;
  /** null = the platform is not running this battery. */
  last: LastCommand | null;
  /** Its own reading of its power, when the sign of that is known. */
  measured: Reading | null;
}

export interface PeakConfig {
  id: number;
  sourceMeterId: number;
  bessMeterId: number;
  thresholdKw: number;
  hysteresisKw: number;
  maxDischargeKw: number;
  minSoc: number | null;
  /** The meter's reading falls when the battery discharges. */
  sourceIncludesBess: boolean;
}

export interface GridBalance {
  siteId: number;
  /** Power at the connection point, positive = import; null = not recent. */
  pcc: Reading | null;
  maxImportKw: number | null;
  /** A positive magnitude. */
  maxExportKw: number | null;
  deadbandKw: number;
  batteries: number[];
}

/** After a stop at a limit, start again only this far away from it. */
const SOC_RESUME_PCT = 2;

const round = (kw: number): number => Math.round(kw * 100) / 100 + 0;
const show = (kw: number): string => `${Math.round(kw * 10) / 10} kW`;

export function strictest(...all: SocLimits[]): SocLimits {
  const mins = all.map((l) => l.minSoc).filter((v): v is number => v !== null);
  const maxs = all.map((l) => l.maxSoc).filter((v): v is number => v !== null);
  return { minSoc: mins.length ? Math.max(...mins) : null, maxSoc: maxs.length ? Math.min(...maxs) : null };
}

/** May the battery move in this direction (positive = discharge)? */
export function socBlocks(kw: number, soc: number | null, limits: SocLimits, before: Blocked | null): Blocked | null {
  if (kw === 0 || (limits.minSoc === null && limits.maxSoc === null)) return null;
  if (soc === null) return "unknown";
  if (kw > 0 && limits.minSoc !== null) {
    if (soc <= limits.minSoc || (before === "low" && soc < Math.min(limits.minSoc + SOC_RESUME_PCT, 100))) return "low";
  }
  if (kw < 0 && limits.maxSoc !== null) {
    if (soc >= limits.maxSoc || (before === "high" && soc > Math.max(limits.maxSoc - SOC_RESUME_PCT, 0))) return "high";
  }
  return null;
}

function blockedReason(blocked: Blocked, soc: number | null, limits: SocLimits): string {
  if (blocked === "unknown") return "no recent state of charge";
  return blocked === "low" ? `charge ${soc} % at its minimum ${limits.minSoc} %` : `charge ${soc} % at its maximum ${limits.maxSoc} %`;
}

/** A wanted power inside what the battery can and may do. */
function within(b: Battery, wanted: number, limits: SocLimits, source: Source, ref: string | null): Decision {
  const kw = round(Math.min(b.maxKw, Math.max(b.minKw, wanted)));
  const blocked = socBlocks(kw, b.soc, limits, b.last?.blocked ?? null);
  if (blocked) return { kw: 0, source, ref, reason: blockedReason(blocked, b.soc, limits), blocked };
  let reason: string | null = null;
  if (wanted !== 0 && kw === 0) reason = `the profile has no register for ${wanted < 0 ? "charging" : "discharging"}`;
  else if (Number.isFinite(wanted) && Math.abs(kw - wanted) >= 0.1) reason = `${show(wanted)} asked, the battery allows ${show(kw)}`;
  return { kw, source, ref, reason, blocked: null };
}

function baseOf(b: Battery): Decision | null {
  if (b.plan) return within(b, b.plan.kw, strictest(b.limits, b.plan), "plan", b.plan.source);
  const s = b.schedule;
  if (!s) return null;
  const full = s.targetKw ?? Infinity;
  const wanted = s.mode === "idle" ? 0 : s.mode === "charge" ? -full : full;
  const own: SocLimits =
    s.mode === "charge" ? { minSoc: null, maxSoc: s.targetSoc } : { minSoc: s.targetSoc, maxSoc: null };
  return within(b, wanted, strictest(b.limits, own), "schedule", String(s.id));
}

/**
 * What the battery is doing. Its own reading once that is newer than the last
 * change, because a battery does not always deliver what it was told.
 */
function powerNow(b: Battery, settleMs: number): number {
  if (!b.last) return b.measured?.value ?? 0;
  return b.measured && b.measured.at >= b.last.changedAt + settleMs ? b.measured.value : b.last.kw;
}

/** What it is going to do. One that nobody wants is brought to rest if the
 *  platform was running it, and otherwise goes on with whatever it does. */
function powerNext(b: Battery, decisions: Map<number, Decision>, settleMs: number): number {
  return decisions.get(b.meterId)?.kw ?? (b.last ? 0 : powerNow(b, settleMs));
}

/** By how much the batteries are about to change what the meters show. */
export function batteryChangeKw(batteries: Battery[], decisions: Map<number, Decision>, settleMs: number): number {
  return batteries.reduce((n, b) => n + powerNext(b, decisions, settleMs) - powerNow(b, settleMs), 0);
}

const lastChange = (batteries: Battery[]): number => Math.max(0, ...batteries.map((b) => b.last?.changedAt ?? 0));

export function decideBatteries(input: {
  batteries: Battery[];
  peaks: PeakConfig[];
  grids: GridBalance[];
  /** Recent power at a meter, positive = import. */
  reading: (meterId: number) => Reading | null;
  /** How long after a change a meter shows its full effect. */
  settleMs: number;
}): Map<number, Decision> {
  const { settleMs } = input;
  const byId = new Map(input.batteries.map((b) => [b.meterId, b]));
  const out = new Map<number, Decision>();
  for (const b of input.batteries) {
    const base = baseOf(b);
    if (base) out.set(b.meterId, base);
  }
  const planned = (b: Battery): number => powerNext(b, out, settleMs);
  const sum = (list: Battery[], of: (b: Battery) => number): number => list.reduce((n, b) => n + of(b), 0);

  // The lowest threshold first: a second battery on the same meter with a
  // higher one comes in when the first is not enough.
  for (const c of [...input.peaks].sort((x, y) => x.thresholdKw - y.thresholdKw || x.id - y.id)) {
    const b = byId.get(c.bessMeterId);
    const sample = input.reading(c.sourceMeterId);
    // Without a recent reading nothing is started, and an event that is
    // running ends: the battery goes back to its base.
    if (!b || !sample) continue;
    const behind = [...new Set(input.peaks.filter((p) => p.sourceMeterId === c.sourceMeterId).map((p) => p.bessMeterId))]
      .map((id) => byId.get(id))
      .filter((x): x is Battery => x !== undefined);
    const running = b.last?.source === "peak" && b.last.ref === String(c.id) ? b.last : null;
    const base = planned(b);
    const raise = (kw: number, reason: string, blocked: Blocked | null = null): void => {
      out.set(b.meterId, { kw: round(kw), source: "peak", ref: String(c.id), reason, blocked });
    };

    // A reading from before the last change says nothing about its effect.
    // Acting on it again would add the same amount twice.
    if (c.sourceIncludesBess && sample.at < lastChange(behind) + settleMs) {
      if (running && (running.target > base || running.blocked)) raise(Math.max(running.target, base), "waiting for the meter to follow", running.blocked);
      continue;
    }
    const load = sample.value + (c.sourceIncludesBess ? sum(behind, (x) => powerNow(x, settleMs)) : 0);
    const others = sum(behind.filter((x) => x !== b), planned);
    const without = load - others - base; // the meter, if this did nothing
    const band = Math.max(c.hysteresisKw, 1, 0.02 * c.thresholdKw);
    const goal = c.thresholdKw - band / 2;
    if (without <= goal || (!running && without <= c.thresholdKw)) continue;

    const limits = strictest(b.limits, b.plan ?? NO_LIMITS, { minSoc: c.minSoc, maxSoc: null });
    const blocked = socBlocks(1, b.soc, limits, b.last?.blocked ?? null);
    const most = blocked ? 0 : Math.min(c.maxDischargeKw, b.maxKw);
    let wanted = base + without - goal;
    if (running && !running.blocked) {
      // Inside the band the setpoint stays: a register is not rewritten for
      // every kilowatt the load moves.
      const asItIs = load - others - running.target;
      if (asItIs <= c.thresholdKw && asItIs >= c.thresholdKw - band) wanted = running.target;
    }
    const kw = Math.max(base, Math.min(wanted, most));
    if (kw > base) raise(kw, `${show(without)} without it, limit ${show(c.thresholdKw)}`, null);
    else if (blocked && !out.has(b.meterId)) raise(0, blockedReason(blocked, b.soc, limits), blocked);
  }

  for (const g of input.grids) {
    // A battery the platform is not running is not its to hold back.
    const own = g.batteries.map((id) => byId.get(id)).filter((b): b is Battery => b !== undefined && (out.has(b.meterId) || b.last !== null));
    const restrict = (b: Battery, kw: number, why: string): void => {
      const d = out.get(b.meterId);
      if (!d || Math.abs(d.kw - kw) < 0.01) return;
      out.set(b.meterId, {
        ...d,
        kw: round(kw),
        source: "grid",
        ref: String(g.siteId),
        reason: `${why}: ${show(d.kw)} asked by ${d.source}${d.ref ? ` ${d.ref}` : ""}`,
      });
    };
    /** Bring the discharge (sign 1) or the charging (−1) down to `total`. */
    const scaleTo = (sign: 1 | -1, total: number, why: string): void => {
      const active = own.filter((b) => planned(b) * sign > 0);
      const now = sum(active, (b) => planned(b) * sign);
      if (now <= total + 0.01) return;
      const factor = Math.max(0, total) / now;
      for (const b of active) restrict(b, planned(b) * factor, why);
    };
    const held = own.filter((b) => b.last?.source === "grid");

    if (!g.pcc || g.pcc.at < lastChange(own) + settleMs) {
      // Not known what crosses the connection now: what was held back stays
      // held back, and with no recent reading at all the batteries alone may
      // not exceed the limit either.
      for (const b of held) {
        const kw = planned(b);
        const before = b.last!.target;
        restrict(b, kw > 0 ? Math.min(kw, Math.max(before, 0)) : Math.max(kw, Math.min(before, 0)), "waiting for the grid meter");
      }
      if (!g.pcc) {
        if (g.maxExportKw !== null) scaleTo(1, g.maxExportKw, "no recent reading from the grid meter");
        if (g.maxImportKw !== null) scaleTo(-1, g.maxImportKw, "no recent reading from the grid meter");
      }
      continue;
    }

    const load = g.pcc.value + sum(own, (b) => powerNow(b, settleMs));
    const crossing = load - sum(own, planned); // the connection, if nothing is taken back
    const band = Math.max(g.deadbandKw, 1);
    const hold = (sign: 1 | -1, limit: number, why: string): void => {
      const over = (sign === 1 ? -crossing : crossing) - limit;
      const wasHeld = held.some((b) => planned(b) * sign > 0);
      if (over <= 0 && !(wasHeld && over > -band)) return;
      const now = sum(own.filter((b) => planned(b) * sign > 0), (b) => planned(b) * sign);
      // As with the peaks: stay where it is while that is inside the band.
      const before = sum(held.filter((b) => planned(b) * sign > 0), (b) => Math.max(0, b.last!.target * sign));
      const overAsItIs = over - (now - before);
      const total = wasHeld && before < now && overAsItIs <= 0 && overAsItIs >= -band ? before : now - (over + band / 2);
      scaleTo(sign, total, why);
    };
    if (g.maxExportKw !== null) hold(1, g.maxExportKw, `export limit ${show(g.maxExportKw)}`);
    if (g.maxImportKw !== null) hold(-1, g.maxImportKw, `import limit ${show(g.maxImportKw)}`);
  }
  return out;
}
