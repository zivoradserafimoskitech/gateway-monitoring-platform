// An energy report as a file: the same tables as on the page, for Excel with
// numbers and dates that can be reckoned with, or as a PDF to print and keep.
import { readFileSync } from "node:fs";
import path from "node:path";
import { PassThrough } from "node:stream";
import fontkit from "@pdf-lib/fontkit";
import ExcelJS from "exceljs";
import { PDFDocument, rgb, type PDFFont, type PDFPage, type RGB } from "pdf-lib";
import {
  cellText,
  dateText,
  markOf,
  NOTES,
  remarksOn,
  reportRows,
  reportTables,
  UNIT,
  type Cell,
  type Column,
  type ColumnKind,
  type EnergyReport,
  type ReportTable,
} from "@contracts/energy-report";
import { reportText } from "@contracts/report-texts";
import type { Language } from "@contracts/server-texts";
import { localDate, tzOffsetMs } from "@contracts/tz";

export const REPORT_FORMATS = ["xlsx", "pdf"] as const;
export type ReportFormat = (typeof REPORT_FORMATS)[number];

export interface ReportFile {
  name: string;
  content: Buffer;
}

export interface Look {
  lang: Language;
  /** Of whoever asks: says when the file was made. */
  timezone: string;
  /** What a schedule is called; it goes above the report. */
  title?: string;
}

export const aboutText = (report: EnergyReport, lang: Language): string => report.name ?? reportText("All sites", lang);

export const periodText = (report: EnergyReport, lang: Language): string =>
  report.from === report.to ? dateText(report.from, lang) : `${dateText(report.from, lang)} – ${dateText(report.to, lang)}`;

export async function reportFile(report: EnergyReport, format: ReportFormat, look: Look): Promise<ReportFile> {
  const content = await (format === "xlsx" ? asExcel(report, look) : asPdf(report, look));
  const named = [look.title ?? reportText("Energy report", look.lang), aboutText(report, look.lang), report.from, report.from === report.to ? "" : report.to];
  return { name: `${fileName(named)}.${format}`, content };
}

/** In any script, but without what a file system takes for something else. */
const fileName = (parts: string[]): string =>
  parts
    .filter(Boolean)
    .join(" ")
    // eslint-disable-next-line no-control-regex
    .replace(/[\\/:*?"<>|\x00-\x1f]+/g, "-")
    .slice(0, 150)
    .trim();

/** What is said above the tables. */
function heading(report: EnergyReport, { lang, timezone, title }: Look): { title: string; lines: string[] } {
  const now = Date.now();
  const made = `${localDate(timezone, now)}T${new Date(now + tzOffsetMs(timezone, new Date(now))).toISOString().slice(11, 16)}`;
  return {
    title: title ?? reportText("Energy report", lang),
    lines: [
      `${aboutText(report, lang)}, ${periodText(report, lang)}`,
      [
        report.timezone ? reportText("Time zone: {}", lang, report.timezone) : null,
        reportText("Made on {}", lang, `${dateText(made, lang)} (${timezone})`),
      ]
        .filter(Boolean)
        .join(" · "),
    ],
  };
}

/** A long report must not hold up everything else that this process does. */
const pause = () => new Promise<void>((resolve) => setImmediate(resolve));
const ROWS_AT_ONCE = 50;

const withoutGrid = (report: EnergyReport, lang: Language): string[] =>
  report.withoutGridMeter.length === 0 ? [] : [reportText("No meter is chosen as the one at the grid connection of: {}", lang, report.withoutGridMeter.join(", "))];

const columnText = ({ name, kind }: Column, lang: Language): string => reportText(name, lang) + (UNIT[kind] ? ` (${UNIT[kind]})` : "");

// ─── Excel ───────────────────────────────────────────────────────────────────

const WIDTH: Record<Exclude<ColumnKind, "text">, number> = { word: 20, time: 13, moment: 18, kwh: 15, kw: 15, factor: 15, percent: 16 };
const NUMBER: Partial<Record<ColumnKind, string>> = { kwh: "#,##0.0", kw: "#,##0.0", factor: "0.000", percent: "0%" };

function excelFormat(kind: ColumnKind, by: EnergyReport["by"], lang: Language): string | undefined {
  const date = lang === "mk" ? "dd.mm.yyyy" : "yyyy-mm-dd";
  if (kind === "time") return by === "day" ? date : lang === "mk" ? "mm.yyyy" : "yyyy-mm";
  return kind === "moment" ? `${date} hh:mm` : NUMBER[kind];
}

/** Dates as dates: Excel has no time zones, it shows what the clocks there did. */
const excelValue = ({ value }: Cell, kind: ColumnKind, lang: Language): string | number | Date | null =>
  typeof value === "string" && (kind === "time" || kind === "moment") ? new Date(Date.parse(value.length > 10 ? `${value}:00Z` : value)) : kind === "word" && value ? reportText(String(value), lang) : value;

const FONT = { name: "Calibri", family: 2, size: 11 };
const BOLD = { ...FONT, bold: true };
/** Names and days begin on the left, numbers end on the right, and so does what
 *  stands above them. */
const isNumber = (kind: ColumnKind): boolean => kind !== "text" && kind !== "word" && kind !== "time";

/** Names as wide as the longest, within reason. What follows the last column is
 *  the one with the remarks. */
function columnWidth({ columns, rows }: ReportTable, i: number): number {
  const kind = columns[i]?.kind;
  if (kind === undefined) return i === columns.length ? 14 : 0;
  return kind === "text" ? rows.reduce((width, row) => Math.min(45, Math.max(width, String(row[i].value ?? "").length + 2)), 14) : WIDTH[kind];
}

/** Written row by row: a large one would take hundreds of megabytes at once. */
async function asExcel(report: EnergyReport, look: Look): Promise<Buffer> {
  const { lang } = look;
  const stream = new PassThrough();
  const chunks: Buffer[] = [];
  stream.on("data", (chunk: Buffer) => chunks.push(chunk));
  const book = new ExcelJS.stream.xlsx.WorkbookWriter({ stream, useStyles: true, useSharedStrings: false });
  book.created = new Date();

  const addSheet = (name: string, tables: ReportTable[], top = 0) => {
    const sheet = book.addWorksheet(reportText(name, lang), {
      pageSetup: { paperSize: 9, orientation: "landscape", fitToPage: true, fitToWidth: 1, fitToHeight: 0 },
      ...(top > 0 ? { views: [{ state: "frozen", ySplit: top }] } : {}),
    });
    for (let i = 0; i <= Math.max(...tables.map((t) => t.columns.length)); i++) {
      sheet.getColumn(i + 1).width = Math.max(...tables.map((t) => columnWidth(t, i)));
    }
    return sheet;
  };
  const line = (sheet: ExcelJS.Worksheet, text: string | null, font: Partial<ExcelJS.Font> = {}) => {
    const row = sheet.addRow([text]);
    row.font = { ...FONT, ...font };
    row.commit();
  };
  const put = async (sheet: ExcelJS.Worksheet, { columns, rows, total }: ReportTable) => {
    const all = total ? [...rows, total] : rows;
    const remarks = all.map((row) => remarksOn(columns, row, lang));
    const remarked = remarks.some((text) => text !== "");
    const head = sheet.addRow([...columns.map((c) => columnText(c, lang)), ...(remarked ? [reportText("Remarks", lang)] : [])]);
    head.eachCell((cell, i) => {
      cell.font = BOLD;
      cell.fill = { type: "pattern", pattern: "solid", fgColor: { argb: "FFEFF2F5" } };
      cell.border = { bottom: { style: "thin" } };
      cell.alignment = { wrapText: true, vertical: "middle", ...(i > columns.length ? { indent: 1 } : { horizontal: isNumber(columns[i - 1].kind) ? "right" : "left" }) };
    });
    head.commit();
    for (const [n, row] of all.entries()) {
      if (n % ROWS_AT_ONCE === 0) await pause();
      const cells = sheet.addRow([...row.map((cell, i) => excelValue(cell, columns[i].kind, lang)), ...(remarked ? [remarks[n]] : [])]);
      columns.forEach(({ kind }, i) => {
        const cell = cells.getCell(i + 1);
        const format = excelFormat(kind, report.by, lang);
        if (format) cell.numFmt = format;
        if (kind === "time") cell.alignment = { horizontal: "left" };
      });
      if (remarked) cells.getCell(columns.length + 1).alignment = { indent: 1 };
      if (row === total) {
        cells.getCell(1).value = reportText("Total", lang);
        cells.eachCell((cell) => {
          cell.font = BOLD;
          cell.border = { top: { style: "thin" } };
        });
      }
      cells.commit();
    }
  };

  const tables = reportTables(report);
  const sheet = addSheet("Energy report", tables);
  const { title, lines } = heading(report, look);
  line(sheet, title, { bold: true, size: 14 });
  for (const text of [...lines, ...withoutGrid(report, lang)]) line(sheet, text);
  for (const t of tables) {
    line(sheet, null);
    line(sheet, tableTitle(t, lang), { bold: true, size: 12 });
    await put(sheet, t);
  }
  sheet.commit();

  // All of it once more in one table, to filter and to reckon with.
  const data = reportRows(report);
  const all = addSheet("Data", [data], 1);
  all.autoFilter = { from: { row: 1, column: 1 }, to: { row: 1, column: data.columns.length } };
  await put(all, data);
  all.commit();
  await book.commit();
  return Buffer.concat(chunks);
}

const tableTitle = (t: ReportTable, lang: Language): string => (t.of ? `${t.of} – ${reportText(t.title, lang).toLowerCase()}` : reportText(t.title, lang));

// ─── PDF ─────────────────────────────────────────────────────────────────────

const PAGE = { width: 841.89, height: 595.28, margin: 36 };
const INK = rgb(0.11, 0.14, 0.18);
const PALE = rgb(0.4, 0.45, 0.5);
const LINE = rgb(0.82, 0.85, 0.88);
const SHADE = rgb(0.937, 0.949, 0.961);
const AMBER = rgb(0.71, 0.33, 0.04);
const SIZE = 8;
const ROW = 13;
const GAP = 6;
/** Nobody leafs through hundreds of pages. */
const MOST_ROWS = 3_000;

let fonts: [Buffer, Buffer] | null = null;
/** The standard fonts of a PDF have no Cyrillic. */
function fontFiles(): [Buffer, Buffer] {
  const file = (name: string) => readFileSync(path.join(process.cwd(), "assets", "fonts", `LiberationSans-${name}.ttf`));
  return (fonts ??= [file("Regular"), file("Bold")]);
}

async function asPdf(report: EnergyReport, look: Look): Promise<Buffer> {
  const { lang } = look;
  const doc = await PDFDocument.create();
  doc.registerFontkit(fontkit);
  const [regular, bold] = await Promise.all(fontFiles().map((f) => doc.embedFont(f, { subset: true })));
  const { title, lines } = heading(report, look);
  doc.setTitle(`${title} – ${lines[0]}`);
  doc.setLanguage(lang);

  const pages: PDFPage[] = [];
  let y = 0;
  const newPage = () => {
    pages.push(doc.addPage([PAGE.width, PAGE.height]));
    y = PAGE.height - PAGE.margin;
  };
  const text = (s: string, x: number, size: number, font: PDFFont, color: RGB = INK) => pages.at(-1)!.drawText(s, { x, y, size, font, color });
  const room = (needed: number) => y - needed >= PAGE.margin + 14;
  const paragraph = (s: string, size: number, font: PDFFont, color: RGB, after: number) => {
    for (const line of inLines(s, font, size, PAGE.width - 2 * PAGE.margin)) {
      if (!room(size * 1.35)) newPage();
      y -= size * 1.35;
      text(line, PAGE.margin, size, font, color);
    }
    y -= after;
  };

  /** Most of the time goes into this, and the same numbers come again. */
  const known = new Map([regular, bold].map((f) => [f, new Map<string, number>()]));
  const widthOf = (s: string, font: PDFFont): number => {
    let width = known.get(font)!.get(s);
    if (width === undefined) known.get(font)!.set(s, (width = font.widthOfTextAtSize(s, SIZE)));
    return width;
  };

  const all = reportTables(report);
  const tables = all.reduce((n, t) => n + t.rows.length, 0) <= MOST_ROWS ? all : all.filter((t) => t.of === null);

  newPage();
  paragraph(title, 16, bold, INK, 2);
  lines.forEach((line, i) => paragraph(line, i === 0 ? 10 : 8, regular, i === 0 ? INK : PALE, 0));
  for (const line of withoutGrid(report, lang)) paragraph(line, 8, regular, AMBER, 0);
  if (tables.length < all.length) paragraph(reportText("Of each device there are only the sums here: its days would fill too many pages. They are in the Excel file.", lang), 8, regular, AMBER, 0);

  const used = new Set<keyof typeof NOTES>();
  for (const t of tables) {
    const columns = t.columns.map((c) => ({ ...c, head: reportText(c.name, lang), unit: UNIT[c.kind] ?? "", right: isNumber(c.kind) }));
    const shown = (row: Cell[], total: boolean) =>
      row.map((cell, i) => {
        if (cell.note && cell.note !== "gaps") used.add(cell.note);
        return total && i === 0 ? reportText("Total", lang) : (markOf(cell) + cellText(cell, columns[i].kind, lang)).replace(/\s+/g, " ");
      });
    const rows = t.rows.map((row) => ({ cells: shown(row, false), notes: row.map((c) => c.note), font: regular }));
    if (t.total) rows.push({ cells: shown(t.total, true), notes: t.total.map((c) => c.note), font: bold });

    const natural = columns.map((c) => Math.max(widthOf(c.head, bold), widthOf(c.unit, bold)));
    for (const [n, row] of rows.entries()) {
      if (n % ROWS_AT_ONCE === 0) await pause();
      row.cells.forEach((s, i) => (natural[i] = Math.max(natural[i], widthOf(s, row.font))));
    }
    const widths = fitted(
      natural.map((w) => w + GAP),
      columns.map((c) => c.kind === "text"),
      PAGE.width - 2 * PAGE.margin,
    );
    const put = (s: string, i: number, font: PDFFont, color: RGB = INK) => {
      if (s === "") return;
      const space = widths[i] - GAP;
      const fits = widthOf(s, font) <= space + 0.01 ? s : cut(s, font, SIZE, space);
      const left = PAGE.margin + widths.slice(0, i).reduce((a, b) => a + b, 0) + GAP / 2;
      text(fits, columns[i].right ? left + space - widthOf(fits, font) : left, SIZE, font, color);
    };
    const whole = widths.reduce((a, b) => a + b, 0);
    const units = columns.some((c) => c.unit);
    const head = () => {
      const height = units ? 24 : 14;
      pages.at(-1)!.drawRectangle({ x: PAGE.margin, y: y - height, width: whole, height, color: SHADE });
      y -= 10;
      columns.forEach((c, i) => put(c.head, i, bold));
      if (units) {
        y -= 9;
        columns.forEach((c, i) => put(c.unit, i, regular, PALE));
      }
      y -= units ? 5 : 4;
    };

    // A heading never stands alone at the foot of a page.
    if (!room(70 + Math.min(rows.length, 3) * ROW)) newPage();
    else y -= 14;
    paragraph(tableTitle(t, lang), 11, bold, INK, 5);
    head();
    for (const [n, row] of rows.entries()) {
      if (n % ROWS_AT_ONCE === 0) await pause();
      // Nor does the sum at the top of one.
      const withSum = t.total !== null && n === rows.length - 2;
      if (!room(withSum ? 2 * ROW : ROW)) {
        newPage();
        head();
      }
      if (row.font === bold) rule(pages.at(-1)!, y, whole, INK);
      y -= ROW - 3;
      row.cells.forEach((s, i) => put(s, i, row.font, row.notes[i] ? AMBER : INK));
      y -= 3;
      rule(pages.at(-1)!, y, whole, LINE);
    }
  }
  if (used.size > 0) y -= 8;
  for (const note of used) paragraph(`${NOTES[note].mark} ${reportText(NOTES[note].text, lang)}`, 8, regular, PALE, 0);

  pages.forEach((page, i) => {
    const s = reportText("Page {} of {}", lang, i + 1, pages.length);
    page.drawText(s, { x: PAGE.width - PAGE.margin - regular.widthOfTextAtSize(s, 7), y: PAGE.margin - 12, size: 7, font: regular, color: PALE });
  });
  return Buffer.from(await doc.save());
}

const rule = (page: PDFPage, y: number, width: number, color: RGB) =>
  page.drawLine({ start: { x: PAGE.margin, y }, end: { x: PAGE.margin + width, y }, thickness: 0.5, color });

/** Columns as wide as what is in them, if there is room. Otherwise the names
 *  give way, and only then everything. */
function fitted(natural: number[], yields: boolean[], room: number): number[] {
  const sum = natural.reduce((a, b) => a + b, 0);
  if (sum <= room) return natural;
  const names = natural.filter((_, i) => yields[i]).reduce((a, b) => a + b, 0);
  const least = Math.min(names, 60 * yields.filter(Boolean).length);
  const left = Math.max(least, room - (sum - names));
  const others = (room - left) / (sum - names);
  return natural.map((w, i) => (yields[i] ? (w * left) / names : w * Math.min(1, others)));
}

function cut(s: string, font: PDFFont, size: number, width: number): string {
  let n = s.length;
  while (n > 0 && font.widthOfTextAtSize(`${s.slice(0, n).trimEnd()}…`, size) > width) n--;
  return n > 0 ? `${s.slice(0, n).trimEnd()}…` : "";
}

function inLines(s: string, font: PDFFont, size: number, width: number): string[] {
  const lines: string[] = [];
  for (const word of s.replace(/\s+/g, " ").split(" ")) {
    const longer = lines.length > 0 ? `${lines.at(-1)} ${word}` : word;
    if (lines.length > 0 && font.widthOfTextAtSize(longer, size) <= width) lines[lines.length - 1] = longer;
    else lines.push(word);
  }
  return lines;
}
