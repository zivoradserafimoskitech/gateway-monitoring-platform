// §9.3: tariff-aware optimisation.
//
// The EMS could discharge on a schedule and shave a peak. Neither knows what
// electricity costs, so the one thing a battery is bought for on a commercial
// site — buying energy when it is cheap and using it when it is dear — had to
// be approximated by a human writing time windows by hand and editing them
// whenever the contract changed.
//
// Two price sources, because both exist in the field and neither covers the
// other: a time-of-use schedule (what most industrial supply contracts are)
// and an imported curve (what a market-exposed site needs, day-ahead). An
// explicit price always wins over the schedule; where neither says anything,
// THERE IS NO PRICE, and nothing is planned for that time.
//
// Here are the prices; what to do with them is in planner.ts. Everything is
// pure.
import { inWindow, localClock, type WeeklyWindow } from "@contracts/tz";

const HOUR_MS = 3_600_000;
/** The shortest time a price holds for. */
export const STEP_MS = 15 * 60_000;

export interface TariffPeriod extends WeeklyWindow {
  importPrice: number;
  exportPrice: number | null;
}

export interface ExplicitPrice {
  /** Start of the hour, or quarter of an hour, UTC. */
  startMs: number;
  importPrice: number;
  exportPrice: number | null;
}

export interface Price {
  importPrice: number;
  exportPrice: number | null;
  source: "explicit" | "schedule";
}

/**
 * The price for one instant, or null when nothing covers it.
 *
 * Null is the important case. A missing price is not zero and not "average":
 * either would have the optimiser cheerfully plan a cycle on a number nobody
 * supplied, and the whole feature's value rests on the numbers being real.
 */
export function priceAt(
  tsMs: number,
  periods: TariffPeriod[],
  explicit: ExplicitPrice[],
  timezone = "UTC",
): Price | null {
  // A market that prices quarters of an hour has an entry for each of them, one
  // that prices hours only the first.
  const from = (step: number): ExplicitPrice | undefined => {
    const start = Math.floor(tsMs / step) * step;
    return explicit.find((e) => e.startMs === start);
  };
  const hit = from(STEP_MS) ?? from(HOUR_MS);
  if (hit) return { importPrice: hit.importPrice, exportPrice: hit.exportPrice, source: "explicit" };
  const { dow, min } = localClock(timezone, new Date(tsMs));
  // Later periods win, so a narrow exception listed after a broad default
  // overrides it rather than being shadowed by it.
  let found: TariffPeriod | null = null;
  for (const p of periods) {
    if (inWindow(p, dow, min)) found = p;
  }
  return found ? { importPrice: found.importPrice, exportPrice: found.exportPrice, source: "schedule" } : null;
}

/** A stretch of time with one price; null where nothing says what it is. */
export interface PriceStep {
  /** Epoch ms. */
  from: number;
  to: number;
  price: Price | null;
}

/**
 * The prices from now on, a quarter of an hour at a time; the first step is
 * what is left of the current one. It ends with the last price that is known.
 */
export function priceCurve(
  fromMs: number,
  toMs: number,
  periods: TariffPeriod[],
  explicit: ExplicitPrice[],
  timezone = "UTC",
): PriceStep[] {
  const out: PriceStep[] = [];
  let known = 0;
  for (let from = fromMs; from < toMs; ) {
    const to = Math.min(toMs, (Math.floor(from / STEP_MS) + 1) * STEP_MS);
    const price = priceAt(from, periods, explicit, timezone);
    out.push({ from, to, price });
    if (price) known = out.length;
    from = to;
  }
  return out.slice(0, known);
}

/**
 * The price a discharged kWh earns.
 *
 * Behind the meter a discharged kWh first AVOIDS an import, so it is worth the
 * import price; it is only worth the export price when export pays better,
 * which is rare but happens on some feed-in contracts. Conflating the two is
 * how a plan looks profitable at an export tariff a third of the retail rate.
 *
 * This assumes the site has load to absorb the discharge, which is the normal
 * case for a commercial site at a peak-price hour. Where it does not, an
 * export limit on the connection keeps the discharge to what the site uses.
 */
export function sellPrice(p: Price): number {
  return p.exportPrice !== null && p.exportPrice > p.importPrice ? p.exportPrice : p.importPrice;
}

// ─── Which tariff applies ────────────────────────────────────────────────────
export interface TariffCandidate {
  id: number;
  siteId: number | null;
  orgId: number | null;
}

/**
 * The tariff that applies to a battery, from the enabled candidates.
 *
 * Most specific first: one bound to the battery's site, then its org's
 * default (no site), then a global default (no site, no org). Among several
 * at the same level the most recently created wins — a new contract
 * supersedes an old one nobody switched off. The first version took whichever
 * row the database returned first, so with two candidates the price a
 * battery was planned against could change between sweeps without anyone
 * touching anything.
 *
 * Rows bound to another site or another org never apply, whatever the query
 * that fetched them let through.
 */
export function pickTariff<T extends TariffCandidate>(rows: T[], siteId: number | null, orgId: number | null): T | null {
  const tier = (r: T): number => {
    if (r.siteId !== null) return siteId !== null && r.siteId === siteId && (r.orgId === null || r.orgId === orgId) ? 0 : -1;
    if (r.orgId !== null) return orgId !== null && r.orgId === orgId ? 1 : -1;
    return 2;
  };
  let best: T | null = null;
  let bestTier = Infinity;
  for (const r of rows) {
    const t = tier(r);
    if (t < 0) continue;
    if (t < bestTier || (t === bestTier && best !== null && r.id > best.id)) {
      best = r;
      bestTier = t;
    }
  }
  return best;
}
