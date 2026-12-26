// Imported prices: what a market-exposed site needs, day-ahead (§9.3).
import { and, eq, inArray } from "drizzle-orm";
import { tariffPrices } from "@db/schema";
import { getDb } from "../queries/connection";
import { STEP_MS } from "./tariff";

const HOUR_MS = 3_600_000;
const QUARTERS = [0, 1, 2, 3].map((q) => q * STEP_MS);
/** More than a year of hours, or a quarter of quarters. */
export const MAX_PRICES = 10_000;
const CHUNK = 500;

export interface ImportedPrice {
  /** Start of the hour, or quarter of an hour, for which it holds. */
  start: Date;
  /** Per kWh. Negative is a price like any other: markets have them. */
  importPrice: number;
  /** null = export is not paid. */
  exportPrice: number | null;
}

/**
 * Store prices, in place of all that was known about the hours they are for.
 * Importing a day again corrects it, also when it was in quarters of an hour
 * before and is in hours now.
 */
export async function importPrices(tariffId: number, source: string, prices: ImportedPrice[]): Promise<number> {
  // A price that starts at 13:07 would never be found again. Of two for the
  // same time the later one counts, as if they had been imported in turn.
  const byStart = new Map(prices.map((p) => [Math.floor(p.start.getTime() / STEP_MS) * STEP_MS, p]));
  const hours = new Set([...byStart.keys()].map((ms) => Math.floor(ms / HOUR_MS) * HOUR_MS));
  const replaced = [...hours].flatMap((h) => QUARTERS.map((q) => new Date(h + q)));
  const rows = [...byStart].map(([ms, p]) => ({
    tariffId,
    hourStart: new Date(ms),
    importPrice: p.importPrice,
    exportPrice: p.exportPrice,
    source,
  }));
  await getDb().transaction(async (tx) => {
    for (let i = 0; i < replaced.length; i += CHUNK) {
      await tx
        .delete(tariffPrices)
        .where(and(eq(tariffPrices.tariffId, tariffId), inArray(tariffPrices.hourStart, replaced.slice(i, i + CHUNK))));
    }
    for (let i = 0; i < rows.length; i += CHUNK) await tx.insert(tariffPrices).values(rows.slice(i, i + CHUNK));
  });
  return rows.length;
}
