// Prices as people have them: a table out of a spreadsheet, or what a power
// exchange publishes. A row is a time, the import price and, where export is
// paid, the export price.
import { parseCsvText } from "@contracts/csv";
import { instantsOf } from "@contracts/tz";

export interface PriceRow {
  start: Date;
  importPrice: number;
  /** null = export is not paid. */
  exportPrice: number | null;
}

/** Digits with either decimal mark: the last one of the two is it. */
function readNumber(cell: string): number | null {
  const s = cell.replace(/\s/g, "");
  if (!/^[+-]?[\d.,]*\d$/.test(s)) return null;
  const decimal = Math.max(s.lastIndexOf("."), s.lastIndexOf(","));
  const whole = decimal < 0 ? s : s.slice(0, decimal);
  const n = Number(`${whole.replace(/[.,]/g, "")}.${decimal < 0 ? "0" : s.slice(decimal + 1)}`);
  return Number.isFinite(n) ? n : null;
}

/** Instants a cell can mean: with an offset one, otherwise by the clocks of
 *  the tariff's zone. Of an interval ("00:00 - 01:00") the beginning counts. */
function readTime(cell: string, timezone: string): number[] {
  const s = cell.trim().replace(/\s+-\s+.*$/, "");
  const m =
    /^(\d{4})-(\d\d)-(\d\d)[T ]+(\d\d?):(\d\d)(?::\d\d(?:\.\d+)?)?\s*(Z|[+-]\d\d:?\d\d)?$/i.exec(s) ??
    // Day first, with dots. With slashes nobody can tell day from month.
    (() => {
      const d = /^(\d\d?)\.(\d\d?)\.(\d{4})\.?,?[T ]+(\d\d?):(\d\d)(?::\d\d)?$/.exec(s);
      return d && [d[0], d[3], d[2], d[1], d[4], d[5], undefined];
    })();
  if (!m) return [];
  const [year, month, day, hour, minute] = m.slice(1, 6).map(Number);
  const local = Date.UTC(year, month - 1, day, hour, minute);
  const back = new Date(local);
  if (back.getUTCMonth() !== month - 1 || back.getUTCDate() !== day || hour > 23 || minute > 59) return [];
  const zone = m[6]?.toUpperCase();
  if (!zone) return instantsOf(timezone, local);
  if (zone === "Z") return [local];
  const [, sign, h, min] = /^([+-])(\d\d):?(\d\d)$/.exec(zone)!;
  return [local - (sign === "-" ? -1 : 1) * (Number(h) * 60 + Number(min)) * 60_000];
}

/**
 * Read a price table. `perKwh` is what a figure in it is worth per kWh: 1, or
 * 1/1000 for prices per MWh. Rows that make no sense come back as they are.
 */
export function readPrices(text: string, timezone: string, perKwh = 1): { prices: PriceRow[]; unread: string[] } {
  const delimiter = text.includes(";") ? ";" : text.includes("\t") ? "\t" : ",";
  const prices: PriceRow[] = [];
  const unread: string[] = [];
  const scale = (n: number): number => Number((n * perKwh).toPrecision(12));
  let last = -Infinity;
  parseCsvText(text, delimiter).forEach((cells, i) => {
    if (i === 0 && !/\d/.test(cells[0])) return; // column titles
    const times = readTime(cells[0], timezone);
    // The hour that comes twice in autumn: the second time it is the later one.
    const start = times.find((ms) => ms > last) ?? times[0];
    const importPrice = readNumber(cells[1] ?? "");
    const exportCell = (cells[2] ?? "").trim();
    const exportPrice = exportCell === "" ? null : readNumber(exportCell);
    if (start === undefined || importPrice === null || (exportCell !== "" && exportPrice === null)) {
      unread.push(cells.join(delimiter));
      return;
    }
    last = start;
    prices.push({ start: new Date(start), importPrice: scale(importPrice), exportPrice: exportPrice === null ? null : scale(exportPrice) });
  });
  return { prices, unread };
}
