// How far each inverter must be held back so that the site stays inside its
// export limit.
//
// Too much PV going out is the one case that needs generation turned down.
// The register takes a ceiling, in percent of rated power, and a ceiling only
// does something once it is below what the inverter is producing: 100 kW of
// panels giving 40 kW on a cloudy day and held to 60 % still give 40. So the
// ceilings are worked out from the measured production, not from the nameplate.
//
// The loop changes the measurement it acts on, so it waits until the grid
// meter has seen the last change, stays put inside a band below the limit, and
// moves by a bounded step.
//
// Pure; tested as a closed loop in curtail.test.ts.
import type { Reading } from "../telemetry/types";
import { toLimitPct, type LimitChannel } from "./power";

export interface CurtailAsset {
  meterId: number;
  /** The lowest number gives up production first. */
  priority: number;
  ratedKw: number;
  channel: LimitChannel;
  /** Recent production; null = unknown. */
  output: Reading | null;
  /** What the inverter has confirmed; null = not limited by the platform. */
  ceiling: { pct: number; changedAt: number } | null;
  /** Its limit register has not been accepting writes. */
  failing: boolean;
  /** It has sent something recently, even if not its production. */
  reachable: boolean;
}

export interface CurtailInput {
  /** Power at the connection point, positive = import; null = not recent. */
  pcc: Reading | null;
  /** A positive magnitude; null = no limit. */
  maxExportKw: number | null;
  /** Width of the band below the limit in which nothing is changed. */
  deadbandKw: number;
  /** The most that production may be moved in one step. */
  maxStepKw: number;
  assets: CurtailAsset[];
  /** How much more the site's batteries are about to deliver than now. */
  batteryChangeKw: number;
  /** When a setpoint on this site last changed, epoch ms. */
  lastChange: number;
  settleMs: number;
}

export interface CurtailResult {
  /** The ceiling of every inverter that needs one. The others are released. */
  ceilings: Map<number, number>;
  /** kW over the limit now; 0 when inside it or unknown. */
  overKw: number;
  /** held: the grid meter says nothing (yet), so everything stays as it is. */
  held: "blind" | "waiting" | null;
}

export function decideCeilings(input: CurtailInput): CurtailResult {
  const { pcc, maxExportKw, settleMs } = input;
  const assets = input.assets.filter((a) => a.ratedKw > 0);
  const limited = assets.filter((a) => a.ceiling);
  const asItIs = (): Map<number, number> => new Map(limited.map((a) => [a.meterId, a.ceiling!.pct]));
  if (maxExportKw === null) return { ceilings: new Map(), overKw: 0, held: null };
  // Releasing is what breaches the agreement, and curtailing more would invent
  // a breach: without a measurement everything stays where it is.
  if (!pcc) return { ceilings: asItIs(), overKw: 0, held: "blind" };
  const band = Math.max(input.deadbandKw, 1);
  const over = -pcc.value + input.batteryChangeKw - maxExportKw;
  const overKw = Math.max(0, over);
  if (pcc.at < input.lastChange + settleMs) return { ceilings: asItIs(), overKw: 0, held: "waiting" };
  if (over <= 0 && (limited.length === 0 || over >= -band)) return { ceilings: asItIs(), overKw, held: null };

  const kwOf = (a: CurtailAsset): number => (a.ceiling ? (a.ceiling.pct / 100) * a.ratedKw : a.ratedKw);
  const settled = (a: CurtailAsset): boolean => !a.ceiling || a.output!.at >= a.ceiling.changedAt + settleMs;
  const known = assets.filter((a) => a.output);
  const unknown = assets.filter((a) => !a.output);
  // Before its ceiling was lowered it produced more; that is safe to assume
  // when cutting, but not a base for giving production back.
  if (over < 0 && !known.every(settled)) return { ceilings: asItIs(), overKw, held: "waiting" };
  const outputOf = (a: CurtailAsset): number => Math.max(0, settled(a) ? a.output!.value : Math.min(a.output!.value, kwOf(a)));

  // How closely an inverter follows its limit; one that does not follow it at
  // all, or cannot be told, produces what it produces and the others make up
  // for it. It keeps being told: it may start to listen.
  const slackOf = (a: CurtailAsset): number => 0.03 * a.ratedKw;
  const ignoring = (a: CurtailAsset): boolean =>
    a.failing || (a.ceiling !== null && settled(a) && outputOf(a) > kwOf(a) + slackOf(a));

  const producing = known.reduce((n, a) => n + outputOf(a), 0);
  const step = Math.max(-input.maxStepKw, Math.min(input.maxStepKw, -(over + band / 2)));
  // Even with every inverter at its rated power the limit would hold: one that
  // produces less than it may is then limited for nothing.
  const harmless = unknown.length === 0 && known.reduce((n, a) => n + a.ratedKw - outputOf(a), 0) <= -(over + band / 2);
  const ceilings = new Map<number, number>();
  let left = Math.max(0, producing + step - known.filter(ignoring).reduce((n, a) => n + outputOf(a), 0));
  for (const a of [...known].sort((x, y) => y.priority - x.priority || y.meterId - x.meterId)) {
    const output = outputOf(a);
    if (!a.ceiling && output <= left) {
      if (!ignoring(a)) left -= output;
      continue; // produces no more than there is room for: leave it alone
    }
    if (harmless && output < kwOf(a) - slackOf(a)) continue;
    const share = Math.min(a.ratedKw, left);
    const pct = toLimitPct(share, a.ratedKw, a.channel);
    if (share < a.ratedKw && pct < a.channel.maxPct) ceilings.set(a.meterId, pct);
    if (ignoring(a)) continue; // what it uses is already taken off
    // At its ceiling it will use all it is given; below it the weather is the
    // limit, and the rest is for the others.
    left = Math.max(0, left - (a.ceiling && output >= kwOf(a) - slackOf(a) ? share : Math.min(output, share)));
  }

  // Inverters whose production is unknown keep their ceiling. They are cut
  // only when the others have nothing left to give, and get back only what the
  // others do not need. One that is silent altogether is asleep: it gets its
  // production back in the morning, when it can be told so.
  const exhausted = over > 0 && known.every((a) => ignoring(a) || outputOf(a) <= 0.5 || (a.ceiling && a.ceiling.pct <= a.channel.minPct));
  let missing = exhausted ? Math.min(input.maxStepKw, over + band / 2) : 0;
  const allFree = ceilings.size === 0;
  for (const a of [...unknown].sort((x, y) => x.priority - y.priority || x.meterId - y.meterId)) {
    let kw = kwOf(a);
    if (missing > 0) {
      const cut = Math.min(missing, kw);
      kw -= cut;
      missing -= cut;
    } else if (a.ceiling && a.reachable && over < -band && allFree && left > 0) {
      const back = Math.min(left, input.maxStepKw);
      kw += back;
      left -= back;
    }
    const pct = toLimitPct(kw, a.ratedKw, a.channel);
    if (pct < a.channel.maxPct) ceilings.set(a.meterId, pct);
  }
  return { ceilings, overKw, held: null };
}

/** kW of rated power held back, for display. */
export function heldBackKw(assets: Array<{ meterId: number; ratedKw: number }>, ceilings: Map<number, number>): number {
  const kw = assets.reduce((n, a) => {
    const pct = ceilings.get(a.meterId);
    return pct === undefined ? n : n + a.ratedKw * (1 - pct / 100);
  }, 0);
  return Math.round(kw * 10) / 10;
}
