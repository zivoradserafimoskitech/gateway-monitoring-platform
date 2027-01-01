// CSV files the browser makes itself.
//
// RFC-4180 quoting + spreadsheet formula-injection guard (v4 F-08): device
// names are user/MQTT-controlled, so cells starting with = + - @ would
// otherwise execute as formulas when the CSV is opened in Excel. Numbers are
// numbers: a minus in front of one is no formula.
import { downloadFile } from "./download";

export function csvCell(v: unknown): string {
  if (typeof v === "number") return String(v);
  let s = String(v ?? "");
  if (/^[=+\-@]/.test(s)) s = `'${s}`;
  return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

export const csvText = (header: string[], rows: unknown[][]): string =>
  [header, ...rows].map((r) => r.map(csvCell).join(",")).join("\n");

/** The byte order mark is what makes Excel read Cyrillic. */
export function downloadCsv(name: string, header: string[], rows: unknown[][]): void {
  downloadFile(name, `\uFEFF${csvText(header, rows)}`, "text/csv;charset=utf-8");
}
