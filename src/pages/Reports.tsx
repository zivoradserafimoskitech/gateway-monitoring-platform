import { useState } from "react";
import { keepPreviousData, useMutation } from "@tanstack/react-query";
import { Link } from "react-router";
import { FileSpreadsheet, FileText, Loader2, Table2 } from "lucide-react";
import { toast } from "sonner";
import { trpc } from "@/providers/trpc";
import { useI18n } from "@/i18n";
import { ReportSchedulesCard } from "@/components/ReportSchedulesCard";
import { ReportTables } from "@/components/ReportTables";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Select, SelectContent, SelectGroup, SelectItem, SelectLabel, SelectTrigger, SelectValue } from "@/components/ui/select";
import { downloadCsv } from "@/lib/csv";
import { downloadFile } from "@/lib/download";
import { browserTimezone, localDay } from "@/lib/time";
import { cn } from "@/lib/utils";
import { cellText, keyFigures, markOf, remarksOn, reportRows, UNIT, type EnergyReport } from "@contracts/energy-report";
import { reportText } from "@contracts/report-texts";
import type { Language } from "@contracts/server-texts";

const ALL = "all";
const PRESETS = ["last7", "thisMonth", "lastMonth", "thisYear", "other"] as const;
type Preset = (typeof PRESETS)[number];
type By = EnergyReport["by"];

/** The first and the last day, and what a row stands for. */
function timeOf(preset: Exclude<Preset, "other">): { from: string; to: string; by: By } {
  const now = new Date();
  const [year, month, day] = [now.getFullYear(), now.getMonth(), now.getDate()];
  switch (preset) {
    case "last7":
      return { from: localDay(new Date(year, month, day - 6)), to: localDay(), by: "day" };
    case "thisMonth":
      return { from: localDay(new Date(year, month, 1)), to: localDay(), by: "day" };
    case "lastMonth":
      return { from: localDay(new Date(year, month - 1, 1)), to: localDay(new Date(year, month, 0)), by: "day" };
    case "thisYear":
      return { from: localDay(new Date(year, 0, 1)), to: localDay(), by: "month" };
  }
}

const TYPE = { xlsx: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", pdf: "application/pdf" };

function saveCsv(report: EnergyReport, lang: Language): void {
  const { columns, rows } = reportRows(report);
  const remarked = rows.some((row) => remarksOn(columns, row, lang));
  downloadCsv(
    `${[reportText("Energy report", lang), report.name ?? reportText("All sites", lang), report.from, report.to].join(" ")}.csv`,
    [...columns.map((c) => reportText(c.name, lang) + (UNIT[c.kind] ? ` (${UNIT[c.kind]})` : "")), ...(remarked ? [reportText("Remarks", lang)] : [])],
    rows.map((row) => [
      ...row.map(({ value }, i) => {
        const { kind } = columns[i];
        return typeof value === "number" && kind === "percent" ? Math.round(value * 1000) / 10 : kind === "word" ? reportText(String(value ?? ""), lang) : value;
      }),
      ...(remarked ? [remarksOn(columns, row, lang)] : []),
    ]),
  );
}

export default function Reports() {
  const { t, lang } = useI18n();
  const r = t.reports;
  const utils = trpc.useUtils();
  const meters = trpc.meters.list.useQuery();
  const sites = trpc.sites.list.useQuery();

  /** "all", "site 3" or "device 7". */
  const [about, setAbout] = useState(ALL);
  const [preset, setPreset] = useState<Preset>("last7");
  const [time, setTime] = useState(() => timeOf("last7"));
  const [kind, id] = about.split(" ");
  const asked = { ...(kind === "site" ? { siteId: Number(id) } : kind === "device" ? { meterId: Number(id) } : {}), ...time, timezone: browserTimezone() };
  const possible = time.from !== "" && time.to !== "" && time.from <= time.to;
  const report = trpc.reports.energy.useQuery(asked, { enabled: possible, placeholderData: keepPreviousData });
  const file = useMutation({
    mutationFn: (format: keyof typeof TYPE) => utils.reports.file.fetch({ report: asked, format, language: lang }).then((made) => ({ ...made, format })),
    onSuccess: ({ name, base64, format }) => downloadFile(name, Uint8Array.from(atob(base64), (c) => c.charCodeAt(0)), TYPE[format]),
    onError: (e) => toast.error(e.message),
  });

  const data = report.error && !report.isFetching ? undefined : report.data;
  const waiting = report.isPlaceholderData;

  return (
    <div className="space-y-6">
      <div>
        <h1 className="text-2xl font-bold tracking-tight">{r.title}</h1>
        <p className="text-sm text-muted-foreground">{r.subtitle}</p>
      </div>

      <div className="flex flex-wrap items-end gap-3">
        <div className="w-full space-y-1.5 sm:w-64">
          <Label htmlFor="report-about">{r.about}</Label>
          <Select value={about} onValueChange={setAbout}>
            <SelectTrigger id="report-about" className="w-full">
              <SelectValue />
            </SelectTrigger>
            <SelectContent className="max-h-80">
              <SelectItem value={ALL}>{r.allSites}</SelectItem>
              {(sites.data ?? []).length > 0 && (
                <SelectGroup>
                  <SelectLabel>{t.common.sites}</SelectLabel>
                  {(sites.data ?? []).map((s) => (
                    <SelectItem key={s.id} value={`site ${s.id}`}>
                      {s.name}
                    </SelectItem>
                  ))}
                </SelectGroup>
              )}
              <SelectGroup>
                <SelectLabel>{t.nav.meters}</SelectLabel>
                {(meters.data ?? []).map((m) => (
                  <SelectItem key={m.id} value={`device ${m.id}`}>
                    {m.name}
                    {m.siteName && <span className="text-xs text-muted-foreground"> · {m.siteName}</span>}
                  </SelectItem>
                ))}
              </SelectGroup>
            </SelectContent>
          </Select>
        </div>
        <div className="space-y-1.5">
          <Label htmlFor="report-period">{r.period}</Label>
          <Select
            value={preset}
            onValueChange={(v) => {
              const chosen = v as Preset;
              setPreset(chosen);
              if (chosen !== "other") setTime(timeOf(chosen));
            }}
          >
            <SelectTrigger id="report-period" className="w-44">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {PRESETS.map((p) => (
                <SelectItem key={p} value={p}>
                  {r[p]}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </div>
        {preset === "other" && (
          <>
            <div className="space-y-1.5">
              <Label htmlFor="report-from">{r.from}</Label>
              <Input id="report-from" type="date" className="w-40" value={time.from} max={time.to} onChange={(e) => setTime({ ...time, from: e.target.value })} />
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="report-to">{r.to}</Label>
              <Input id="report-to" type="date" className="w-40" value={time.to} min={time.from} onChange={(e) => setTime({ ...time, to: e.target.value })} />
            </div>
          </>
        )}
        <div className="space-y-1.5">
          <Label htmlFor="report-by">{r.by}</Label>
          <Select value={time.by} onValueChange={(v) => setTime({ ...time, by: v as By })}>
            <SelectTrigger id="report-by" className="w-32">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="day">{r.byDay}</SelectItem>
              <SelectItem value="month">{r.byMonth}</SelectItem>
            </SelectContent>
          </Select>
        </div>
        {data && data.devices.length > 0 && (
          <div className="flex flex-wrap gap-2 sm:ml-auto">
            {(
              [
                ["xlsx", "Excel", FileSpreadsheet],
                ["pdf", "PDF", FileText],
              ] as const
            ).map(([format, name, Icon]) => (
              <Button key={format} variant="outline" className="gap-2" disabled={file.isPending || waiting} onClick={() => file.mutate(format)}>
                {file.isPending && file.variables === format ? <Loader2 className="h-4 w-4 animate-spin" /> : <Icon className="h-4 w-4" />} {name}
              </Button>
            ))}
            <Button variant="outline" className="gap-2" disabled={waiting} onClick={() => saveCsv(data, lang)}>
              <Table2 className="h-4 w-4" /> CSV
            </Button>
          </div>
        )}
      </div>

      {report.error && !report.isFetching ? (
        <p className="rounded-md border border-red-200 bg-red-50 p-3 text-sm text-red-800 dark:border-red-900 dark:bg-red-950 dark:text-red-200">{report.error.message}</p>
      ) : !possible ? null : !data ? (
        <p className="py-10 text-center text-sm text-muted-foreground">{t.common.loading}</p>
      ) : data.devices.length === 0 ? (
        <p className="py-10 text-center text-sm text-muted-foreground">{r.noDevices}</p>
      ) : (
        <div className={cn("space-y-6 transition-opacity", waiting && "opacity-60")}>
          <Sums report={data} />
          {data.withoutGridMeter.length > 0 && (
            <p className="text-sm text-amber-700 dark:text-amber-400">
              {reportText("No meter is chosen as the one at the grid connection of: {}", lang, data.withoutGridMeter.join(", "))}{" "}
              <Link to="/gateways" className="underline">
                {r.chooseIt}
              </Link>
            </p>
          )}
          <ReportTables report={data} />
          <p className="text-xs text-muted-foreground">{data.timezone ? reportText("Time zone: {}", lang, data.timezone) : r.zones}</p>
        </div>
      )}

      <ReportSchedulesCard />
    </div>
  );
}

/** The sums of the whole time; a moment belongs to the figure before it. */
function Sums({ report }: { report: EnergyReport }) {
  const { lang } = useI18n();
  const figures = keyFigures(report);
  return (
    <div className="grid grid-cols-2 gap-3 sm:gap-4 md:grid-cols-3 xl:grid-cols-6">
      {figures.map(({ column, cell }, i) => {
        if (column.kind === "moment") return null;
        const next = figures[i + 1];
        return (
          <Card key={column.name} className="gap-1.5 py-4">
            <CardHeader className="px-4">
              <CardTitle className="text-xs font-medium text-muted-foreground">{reportText(column.name, lang)}</CardTitle>
            </CardHeader>
            <CardContent className="px-4">
              <p className="text-xl font-semibold">
                {markOf(cell)}
                {cellText(cell, column.kind, lang)} <span className="text-xs font-normal text-muted-foreground">{UNIT[column.kind]}</span>
              </p>
              {next?.column.kind === "moment" && <p className="text-xs text-muted-foreground">{cellText(next.cell, "moment", lang)}</p>}
            </CardContent>
          </Card>
        );
      })}
    </div>
  );
}
