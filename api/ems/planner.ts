// When to charge and when to discharge a battery, given what electricity will
// cost (§9.3). Pure: optimizer.ts gathers what it needs and stores the plan.
//
// The hours are gone through backwards. For every state of charge: what is the
// most that can still be earned from here on? For the time after a step that
// is known already, so each step weighs only its own choices. This takes into
// account what pairing cheap hours with dear ones cannot — what is in the
// battery now, how long it takes to fill, that a kWh sold at five could have
// been sold at six, and that less comes out than went in.
import { sellPrice, type Price, type PriceStep } from "./tariff";

export interface BatteryLimits {
  /** What the battery holds between 0 and 100 %, kWh. */
  capacityKwh: number;
  maxChargeKw: number;
  maxDischargeKw: number;
  /** Round-trip efficiency, 0–1. */
  roundTripEfficiency: number;
  minSocPct: number;
  maxSocPct: number;
  /**
   * What one equivalent full cycle costs in wear, in currency.
   *
   * This is the number that decides whether arbitrage is worth doing at all.
   * A battery has a finite number of cycles in it; spending one to capture a
   * spread smaller than the wear it costs loses money while every chart says
   * the plan was a success. Zero is legitimate for a leased asset, but it has
   * to be chosen.
   */
  cycleCost: number;
}

/** A setpoint holds until the next one. Positive = discharge. */
export interface PlanSetpoint {
  ts: string;
  kw: number;
}

export interface PlanBlock {
  /** Epoch ms. */
  from: number;
  to: number;
  kw: number;
  /** null = nothing prices this time, so nothing is done in it. */
  price: Price | null;
  /** State of charge at its end. */
  socPct: number;
}

export interface PlanResult {
  blocks: PlanBlock[];
  setpoints: PlanSetpoint[];
  /** What the plan earns compared with leaving the battery as it is, before
   *  wear. Energy it takes from the store costs what putting it back costs. */
  grossMargin: number;
  wearCost: number;
  /** After wear. Never negative: doing nothing is always one of the choices. */
  netMargin: number;
  /** Why nothing is to be done, when that is the plan; or why there is none. */
  reason: PlanReason | null;
}

/** Shown to people in their language: t.tariff.reasons. */
export type PlanReason = "no_prices" | "no_capacity" | "no_usable_energy" | "not_worth_it";

const HOUR_MS = 3_600_000;
/** Steps of the state of charge between its limits. */
const LEVELS = 200;
/** The powers that are weighed, as parts of the greatest; negative = charge. */
const PARTS = [1, -1, 0.9, -0.9, 0.8, -0.8, 0.7, -0.7, 0.6, -0.6, 0.5, -0.5, 0.4, -0.4, 0.3, -0.3, 0.2, -0.2, 0.1, -0.1];
/** Not worth moving the battery for (in the tariff's currency). */
const TRIFLE = 1e-6;
/** An inverter that runs far below its rating wastes much of what it moves:
 *  better this part of the power for a while than a trickle all night. */
const GENTLEST = 0.25;

const clamp = (v: number, low: number, high: number): number => Math.min(high, Math.max(low, v));

export function planBattery(steps: PriceStep[], limits: BatteryLimits, socPct: number): PlanResult {
  const none = (reason: PlanReason): PlanResult => ({ blocks: [], setpoints: [], grossMargin: 0, wearCost: 0, netMargin: 0, reason });
  const prices = steps.map((s) => s.price).filter((p): p is Price => p !== null);
  if (prices.length === 0) return none("no_prices");
  const greatest = (discharge: boolean): number => Math.max(0, discharge ? limits.maxDischargeKw : limits.maxChargeKw);
  if (!(limits.capacityKwh > 0) || !(greatest(true) + greatest(false) > 0)) return none("no_capacity");
  const lowest = clamp(limits.minSocPct, 0, 100);
  const usable = (limits.capacityKwh * (clamp(limits.maxSocPct, 0, 100) - lowest)) / 100;
  if (!(usable > 0)) return none("no_usable_energy");

  // Half of the losses on the way in, half on the way out.
  const oneWay = Math.sqrt(clamp(limits.roundTripEfficiency, 0.01, 1));
  const wearPerKwh = limits.cycleCost / limits.capacityKwh;
  const hours = steps.map((s) => (s.to - s.from) / HOUR_MS);

  // From here on "stored" is the energy above the lowest state of charge.
  const after = (stored: number, kw: number, h: number): number =>
    kw < 0 ? Math.min(usable, stored - kw * h * oneWay) : Math.max(0, stored - (kw * h) / oneWay);
  const cash = (price: Price, change: number): number =>
    change > 0 ? -(change / oneWay) * price.importPrice : -change * oneWay * sellPrice(price);
  const wear = (change: number): number => Math.max(0, -change) * wearPerKwh;

  // What is left at the end is worth what putting it back would cost. Without
  // that every plan would empty the battery in its last hours, at any price.
  const refill = Math.max(0, Math.min(...prices.map((p) => p.importPrice))) / oneWay;

  /** What a store is worth at the beginning of each step, by level. */
  const worth: Float64Array[] = new Array(steps.length + 1);
  const level = usable / LEVELS;
  worth[steps.length] = Float64Array.from({ length: LEVELS + 1 }, (_, l) => l * level * refill);
  const worthOf = (table: Float64Array, stored: number): number => {
    const x = clamp(stored / level, 0, LEVELS);
    const l = Math.min(LEVELS - 1, Math.floor(x));
    return table[l] + (table[l + 1] - table[l]) * (x - l);
  };
  /** The best way through step i: where the store should be at its end. */
  const best = (i: number, stored: number): { stored: number; worth: number } => {
    const { price } = steps[i];
    let top = { stored, worth: worthOf(worth[i + 1], stored) };
    if (price === null) return top;
    for (const part of PARTS) {
      const to = after(stored, part * greatest(part > 0), hours[i]);
      const all = cash(price, to - stored) - wear(to - stored) + worthOf(worth[i + 1], to);
      if (all > top.worth + TRIFLE) top = { stored: to, worth: all };
    }
    return top;
  };
  for (let i = steps.length - 1; i >= 0; i--) {
    worth[i] = Float64Array.from({ length: LEVELS + 1 }, (_, l) => best(i, l * level).worth);
  }

  const start = clamp((limits.capacityKwh * (socPct - lowest)) / 100, 0, usable);
  const path = [start];
  for (let i = 0; i < steps.length; i++) path.push(best(i, path[i]).stored);

  // While the price stays the same it makes no difference when the energy is
  // moved, so it is spread out: an even, lower power is easier on the battery
  // and on the connection than full power followed by nothing.
  const same = (a: Price | null, b: Price | null): boolean =>
    a?.importPrice === b?.importPrice && (a?.exportPrice ?? null) === (b?.exportPrice ?? null) && (a === null) === (b === null);
  const blocks: PlanBlock[] = [];
  let grossMargin = refill * (path[steps.length] - start);
  let wearCost = 0;
  let stored = start;
  for (let i = 0, end: number; i < steps.length; i = end) {
    const { price } = steps[i];
    end = i + 1;
    while (end < steps.length && same(price, steps[end].price)) end++;
    const change = path[end] - path[i];
    if (price) grossMargin += cash(price, change);
    wearCost += wear(change);
    const kwh = change > 0 ? change / oneWay : -change * oneWay; // at the terminals
    const pace = Math.max(kwh / hours.slice(i, end).reduce((n, h) => n + h, 0), GENTLEST * greatest(change < 0));
    let left = kwh;
    for (let k = i; k < end; k++) {
      const now = Math.min(left, pace * hours[k]);
      left -= now;
      stored += change > 0 ? now * oneWay : -now / oneWay;
      const kw = Math.round(((change > 0 ? -now : now) / hours[k]) * 100) / 100 + 0;
      const soc = Math.round((lowest + (100 * stored) / limits.capacityKwh) * 10) / 10;
      const last = blocks.at(-1);
      if (last && last.kw === kw && k > i) Object.assign(last, { to: steps[k].to, socPct: soc });
      else blocks.push({ from: steps[k].from, to: steps[k].to, kw, price, socPct: soc });
    }
  }
  const idle = blocks.every((b) => b.kw === 0);
  return {
    blocks,
    setpoints: blocks
      .filter((b, i) => i === 0 || b.kw !== blocks[i - 1].kw)
      .map((b) => ({ ts: new Date(b.from).toISOString(), kw: b.kw })),
    grossMargin,
    wearCost,
    netMargin: grossMargin - wearCost,
    reason: idle ? "not_worth_it" : null,
  };
}
