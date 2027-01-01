// An energy report: what it holds, and the tables it is shown in. The page draws
// these tables and the server writes the same ones into files, so that nobody
// finds other numbers in a mail than on the screen.
//
// Names of columns are in English here; report-texts.ts says them otherwise.
import { ENERGY_FLOWS, DEVICE_TYPE_LABELS, type DeviceType, type EnergyFlow } from "./devices";
import { reportText } from "./report-texts";
import type { Language } from "./server-texts";
import { COVERAGE_OK } from "./types";

/**
 * measured: between readings of a counter, as it should be.
 * estimated: it is known only roughly how much of it belongs to this time, the
 *   time is not over or not covered, or the counter started anew.
 * missing: nothing is known.
 */
export type Quality = "measured" | "estimated" | "missing";

export interface Energy {
  kwh: number | null;
  quality: Quality;
  /** The counter started anew in this time. */
  restart: boolean;
}

/** What a device, or a place, has done with energy. What it cannot do is absent. */
export type Energies = Partial<Record<EnergyFlow, Energy>>;

/** The highest demand: what the device says itself, otherwise the highest
 *  average of a quarter of an hour. */
export interface Peak {
  kw: number;
  /** When, as the clocks there show it: "2026-12-27T14:15". */
  at: string;
}

export interface DeviceTime {
  energies: Energies;
  peak: Peak | null;
  powerFactor: number | null;
  /** The share of the time, as far as it has passed, for which there is data. */
  coverage: number | null;
}

export interface SiteTime {
  energies: Energies;
  /** What was used there; null without a meter at the grid connection. */
  used: Energy | null;
  /** The share of the production that was not fed into the grid. */
  ownUse: number | null;
  /** The share of what was used that did not come from the grid. */
  selfSufficiency: number | null;
  /** At the grid connection. */
  peak: Peak | null;
}

export interface ReportDevice {
  id: number;
  name: string;
  deviceType: DeviceType;
  site: string | null;
  /** The name of the device that this one is a part of. */
  partOf: string | null;
  /** One for each of the report's times. */
  times: DeviceTime[];
  total: DeviceTime;
}

export interface ReportSite {
  name: string;
  times: SiteTime[];
  total: SiteTime;
}

export interface EnergyReport {
  about: "device" | "site" | "all";
  /** Of the device or the site. */
  name: string | null;
  /** The first and the last day, as the calendar there has them. */
  from: string;
  to: string;
  by: "day" | "month";
  /** "2026-12-27", or "2026-12". */
  times: string[];
  /** Null when its sites are in different ones: each has its own days. */
  timezone: string | null;
  /** Empty when it is about a device. */
  sites: ReportSite[];
  /** All of them, when there are several. */
  together: Omit<ReportSite, "name"> | null;
  /** Of these sites nobody has said which meter is at the grid connection. */
  withoutGridMeter: string[];
  devices: ReportDevice[];
}

// ─── Tables ──────────────────────────────────────────────────────────────────

export type ColumnKind = "text" | "word" | "time" | "kwh" | "kw" | "moment" | "factor" | "percent";

/** estimated, restart: see Energy. gaps: a good part of the data is missing. */
export type Note = "estimated" | "restart" | "gaps";

export interface Column {
  name: string;
  /**
   * text: as it is, a name. word: to be translated. time: a day or a month.
   * moment: "2026-12-27T14:15". percent: a share, 0..1.
   */
  kind: ColumnKind;
}

export interface Cell {
  value: string | number | null;
  note?: Note;
}

export interface ReportTable {
  title: string;
  /** The name of the device that it is about. */
  of: string | null;
  columns: Column[];
  rows: Cell[][];
  total: Cell[] | null;
}

export const UNIT: Partial<Record<ColumnKind, string>> = { kwh: "kWh", kw: "kW", percent: "%" };

/** What the marks in a table mean. */
export const NOTES: Record<Exclude<Note, "gaps">, { mark: string; text: string }> = {
  estimated: { mark: "≈", text: "Roughly: for part of the time there are no readings" },
  restart: { mark: "†", text: "The counter started anew: another meter, or a cleared memory" },
};

const FLOW_NAME: Record<EnergyFlow, string> = {
  importKwh: "From the grid",
  exportKwh: "To the grid",
  producedKwh: "Produced",
  chargedKwh: "Charged",
  dischargedKwh: "Discharged",
};

/** A column with what it shows of a row. */
interface Source<T> extends Column {
  of: (row: T) => Cell;
}
const column = <T>(name: string, kind: ColumnKind, of: (row: T) => Cell | string | number | null): Source<T> => ({
  name,
  kind,
  of: (row) => {
    const cell = of(row);
    return cell !== null && typeof cell === "object" ? cell : { value: cell };
  },
});

const energyCell = (e: Energy | null | undefined): Cell =>
  !e || e.kwh === null ? { value: null } : { value: e.kwh, ...(e.restart ? { note: "restart" as const } : e.quality === "measured" ? {} : { note: "estimated" as const }) };
const coverageCell = (share: number | null): Cell => ({ value: share, ...(share !== null && share < COVERAGE_OK ? { note: "gaps" as const } : {}) });

const flowsIn = (all: Energies[]): EnergyFlow[] => ENERGY_FLOWS.filter((flow) => all.some((e) => e[flow]));

function table<T>(title: string, of: string | null, columns: Array<Source<T>>, rows: T[], total?: T): ReportTable {
  const show = (row: T) => columns.map((c) => c.of(row));
  return { title, of, columns: columns.map(({ name, kind }) => ({ name, kind })), rows: rows.map(show), total: total === undefined ? null : show(total) };
}

const timeColumn = (report: EnergyReport): Column => ({ name: report.by === "day" ? "Day" : "Month", kind: "time" });

/** One row for each time, with the sum below when there are several. */
function byTime<T>(report: EnergyReport, title: string, of: string | null, columns: Array<Source<T>>, times: T[], total: T): ReportTable {
  const all = table(title, of, columns, times, times.length > 1 ? total : undefined);
  return {
    ...all,
    columns: [timeColumn(report), ...all.columns],
    rows: all.rows.map((cells, i) => [{ value: report.times[i] }, ...cells]),
    total: all.total && [{ value: null }, ...all.total],
  };
}

const siteColumns = (all: SiteTime[], peak: boolean): Array<Source<SiteTime>> => [
  ...flowsIn(all.map((t) => t.energies)).map((flow) => column<SiteTime>(FLOW_NAME[flow], "kwh", (t) => energyCell(t.energies[flow]))),
  ...(all.some((t) => t.used) ? [column<SiteTime>("Used", "kwh", (t) => energyCell(t.used))] : []),
  ...(all.some((t) => t.ownUse !== null) ? [column<SiteTime>("Own use", "percent", (t) => t.ownUse)] : []),
  ...(all.some((t) => t.selfSufficiency !== null) ? [column<SiteTime>("Self-sufficiency", "percent", (t) => t.selfSufficiency)] : []),
  ...(peak && all.some((t) => t.peak)
    ? [column<SiteTime>("Peak", "kw", (t) => t.peak?.kw ?? null), column<SiteTime>("Peak at", "moment", (t) => t.peak?.at ?? null)]
    : []),
];

const deviceColumns = (all: DeviceTime[]): Array<Source<DeviceTime>> => [
  ...flowsIn(all.map((t) => t.energies)).map((flow) => column<DeviceTime>(FLOW_NAME[flow], "kwh", (t) => energyCell(t.energies[flow]))),
  ...(all.some((t) => t.peak)
    ? [column<DeviceTime>("Peak", "kw", (t) => t.peak?.kw ?? null), column<DeviceTime>("Peak at", "moment", (t) => t.peak?.at ?? null)]
    : []),
  ...(all.some((t) => t.powerFactor !== null) ? [column<DeviceTime>("Power factor", "factor", (t) => t.powerFactor)] : []),
  column<DeviceTime>("Time with data", "percent", (t) => coverageCell(t.coverage)),
];

/** Columns about one part of each row. */
const through = <T, R>(columns: Array<Source<T>>, part: (row: R) => T): Array<Source<R>> => columns.map((c) => ({ ...c, of: (row) => c.of(part(row)) }));

/** Has it said anything at all? If not, its days have nothing to add. */
const said = ({ energies, peak, coverage }: DeviceTime): boolean => Boolean(coverage) || peak !== null || Object.keys(energies).length > 0;

/** The tables of a report. Those with the days of every device are left out when
 *  it is about all sites: they are in `reportRows`. */
export function reportTables(report: EnergyReport): ReportTable[] {
  const { sites, together, devices } = report;
  const tables: ReportTable[] = [];
  if (together) {
    const columns = siteColumns(sites.map((s) => s.total), true);
    tables.push(table<ReportSite>("Sites", null, [column("Site", "text", (s) => s.name), ...through(columns, (s: ReportSite) => s.total)], sites));
    // The highest demands of several sites are not at the same time.
    tables.push(byTime(report, "All sites together", null, siteColumns([...together.times, together.total], false), together.times, together.total));
  } else if (sites.length > 0) {
    const [{ times, total }] = sites;
    tables.push(byTime(report, "The site", null, siteColumns([...times, total], true), times, total));
  }
  if (report.about !== "device") {
    tables.push(
      table<ReportDevice>(
        "Devices",
        null,
        [
          column("Device", "text", (d) => d.name),
          ...(report.about === "all" ? [column<ReportDevice>("Site", "text", (d) => d.site)] : []),
          column("Kind", "word", (d) => DEVICE_TYPE_LABELS[d.deviceType]),
          ...(devices.some((d) => d.partOf) ? [column<ReportDevice>("Part of", "text", (d) => d.partOf)] : []),
          ...through(deviceColumns(devices.map((d) => d.total)), (d: ReportDevice) => d.total),
        ],
        devices,
      ),
    );
  }
  if (report.about !== "all") {
    for (const d of devices.filter((d) => report.about === "device" || said(d.total))) tables.push(byTime(report, report.by === "day" ? "Day by day" : "Month by month", d.name, deviceColumns([...d.times, d.total]), d.times, d.total));
  }
  return tables;
}

/** What matters most: the sums of the whole time. */
export function keyFigures(report: EnergyReport): Array<{ column: Column; cell: Cell }> {
  const first = reportTables(report).find((t) => t.columns[0].kind === "time");
  const row = first && (first.total ?? first.rows[0]);
  return row ? first.columns.flatMap((column, i) => (i > 0 && row[i].value !== null ? [{ column, cell: row[i] }] : [])) : [];
}

/** Everything about every device in one table, for programs that read it. */
export function reportRows(report: EnergyReport): ReportTable {
  const all = report.devices.flatMap((device) => device.times.map((time, i) => ({ device, time, at: report.times[i] })));
  type Row = (typeof all)[number];
  return table<Row>(
    "Data",
    null,
    [
      column("Site", "text", (r) => r.device.site),
      column("Device", "text", (r) => r.device.name),
      column("Kind", "word", (r) => DEVICE_TYPE_LABELS[r.device.deviceType]),
      { ...timeColumn(report), of: (r) => ({ value: r.at }) },
      ...through(deviceColumns(report.devices.flatMap((d) => d.times)), (r: Row) => r.time),
    ],
    all,
  );
}

// ─── Written out ─────────────────────────────────────────────────────────────

const LOCALE: Record<Language, string> = { en: "en-US", mk: "de-DE" }; // digits as in Macedonian, which Chromium does not know
const DIGITS: Partial<Record<ColumnKind, number>> = { kwh: 1, kw: 1, factor: 3, percent: 0 };
const numbers = new Map<string, Intl.NumberFormat>();

function written(value: number, kind: ColumnKind, lang: Language): string {
  const key = `${lang} ${kind}`;
  let format = numbers.get(key);
  if (!format) {
    const digits = DIGITS[kind] ?? 0;
    numbers.set(key, (format = new Intl.NumberFormat(LOCALE[lang], { minimumFractionDigits: digits, maximumFractionDigits: digits })));
  }
  return format.format(kind === "percent" ? value * 100 : value);
}

/** "2026-12-27", "2026-12" or "2026-12-27T14:15", as it is written there. */
export function dateText(date: string, lang: Language): string {
  const [day, time] = date.split("T");
  return [lang === "mk" ? day.split("-").reverse().join(".") : day, time].filter(Boolean).join(" ");
}

/** What goes in front of a value that has something to be said about it. */
export const markOf = ({ note }: Cell): string => (note && note !== "gaps" ? `${NOTES[note].mark} ` : "");

/** What a cell shows, without its mark. The unit is in the heading. */
export function cellText({ value }: Cell, kind: ColumnKind, lang: Language): string {
  if (value === null) return "";
  if (typeof value === "number") return written(value, kind, lang);
  if (kind === "word") return reportText(value, lang);
  return kind === "time" || kind === "moment" ? dateText(value, lang) : value;
}

/** What has to be said about a row, in words, and about which of its numbers. */
export const remarksOn = (columns: Column[], row: Cell[], lang: Language): string =>
  (Object.keys(NOTES) as Array<keyof typeof NOTES>)
    .flatMap((note) => {
      const about = columns.filter((_, i) => row[i].note === note).map((c) => reportText(c.name, lang));
      return about.length > 0 ? [`${reportText(NOTES[note].text, lang)} (${about.join(", ")})`] : [];
    })
    .join("; ");
