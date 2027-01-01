// What was measured, over time: one line for each thing, on one axis. The same
// numbers are also there as a table, and as a file.
import { useMemo, useState } from "react";
import { Area, CartesianGrid, ComposedChart, Line, ReferenceLine, ResponsiveContainer, Tooltip, XAxis, YAxis } from "recharts";
import { ChartLine, Download, Table2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { EmptyRow, fmt, fmtClock, fmtDay, fmtMonth, fmtTime } from "@/components/shared";
import { useI18n } from "@/i18n";
import { downloadCsv } from "@/lib/csv";
import { cn } from "@/lib/utils";
import { longestStep, timeAxis, valueAxis } from "./axes";

export interface ChartLineOf {
  key: string;
  name: string;
  /** A variable of index.css, such as "--line-1". */
  color: string;
}

export interface ChartPoint {
  /** Epoch ms. */
  at: number;
  values: Record<string, number | null>;
  /** Of the only line: the lowest and the highest value around it. */
  band?: [number, number] | null;
}

interface Props {
  points: ChartPoint[];
  lines: ChartLineOf[];
  unit: string;
  from: number;
  to: number;
  /** How far apart points are, in ms, when nothing is missing. */
  stepMs: number;
  /** Something newer is on its way: what is there stays, a little paler. */
  waiting?: boolean;
  /** Of the file, without its ending. */
  fileName: string;
}

type Row = { at: number; band: [number, number] | null } & Record<string, unknown>;

const color = (line: ChartLineOf) => `var(${line.color})`;

/** A short stroke of the line, beside its name. */
const Key = ({ line }: { line: ChartLineOf }) => <span aria-hidden className="h-0.5 w-4 shrink-0 rounded-full" style={{ background: color(line) }} />;

export function TimeChart({ points, lines, unit, from, to, stepMs, waiting = false, fileName }: Props) {
  const { t } = useI18n();
  const [asTable, setAsTable] = useState(false);

  const rows = useMemo(() => {
    const longest = longestStep(points.map((p) => p.at), stepMs);
    return points.flatMap((p, i): Row[] => {
      const row: Row = { at: p.at, band: p.band ?? null, ...p.values };
      const next = points[i + 1];
      return next && next.at - p.at > longest ? [row, { at: p.at + stepMs, band: null }] : [row];
    });
  }, [points, stepMs]);
  const axis = useMemo(() => timeAxis(from, to), [from, to]);
  const shown = { time: fmtClock, day: fmtDay, month: fmtMonth }[axis.by];
  const scale = valueAxis(unit, points.flatMap((p) => [...lines.flatMap((l) => p.values[l.key] ?? []), ...(p.band ?? [])]));
  const below = scale.ticks[0] < 0;

  const download = () =>
    downloadCsv(
      `${fileName}.csv`,
      [t.chart.time, ...lines.map((l) => `${l.name}${unit ? ` (${unit})` : ""}`), ...(points.some((p) => p.band) ? [t.chart.lowest, t.chart.highest] : [])],
      points.map((p) => [new Date(p.at).toISOString(), ...lines.map((l) => p.values[l.key] ?? ""), ...(p.band ?? [])]),
    );

  return (
    <div className="space-y-2">
      <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-1">
        <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-xs text-muted-foreground">
          {lines.length > 1 &&
            lines.map((l) => (
              <span key={l.key} className="inline-flex items-center gap-1.5">
                <Key line={l} /> {l.name}
              </span>
            ))}
          {unit && <span>{lines.length > 1 ? `· ${unit}` : unit}</span>}
        </div>
        <div className="flex gap-1">
          <Button size="sm" variant="ghost" className="gap-1.5 text-xs" onClick={() => setAsTable((v) => !v)} aria-pressed={asTable}>
            {asTable ? <ChartLine className="h-3.5 w-3.5" /> : <Table2 className="h-3.5 w-3.5" />}
            {asTable ? t.chart.asChart : t.chart.asTable}
          </Button>
          <Button size="sm" variant="ghost" className="gap-1.5 text-xs" onClick={download} disabled={points.length === 0}>
            <Download className="h-3.5 w-3.5" /> CSV
          </Button>
        </div>
      </div>

      <div className={cn("h-72 transition-opacity", waiting && "opacity-60")}>
        {asTable ? (
          <div className="h-full overflow-y-auto rounded-md border">
            <Table>
              <TableHeader className="sticky top-0 bg-card">
                <TableRow>
                  <TableHead>{t.chart.time}</TableHead>
                  {lines.map((l) => (
                    <TableHead key={l.key} className="text-right">
                      {l.name}
                    </TableHead>
                  ))}
                </TableRow>
              </TableHeader>
              <TableBody className="tabular-nums">
                {points.length === 0 && <EmptyRow columns={lines.length + 1}>{t.common.noData}</EmptyRow>}
                {[...points].reverse().map((p) => (
                  <TableRow key={p.at}>
                    <TableCell>{fmtTime(new Date(p.at))}</TableCell>
                    {lines.map((l) => (
                      <TableCell key={l.key} className="text-right">
                        {fmt(p.values[l.key])}
                      </TableCell>
                    ))}
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          </div>
        ) : points.length === 0 ? (
          <p className="flex h-full items-center justify-center text-sm text-muted-foreground">{waiting ? t.common.loading : t.chart.nothing}</p>
        ) : (
          <ResponsiveContainer width="100%" height="100%">
            <ComposedChart data={rows} margin={{ top: 8, right: 8, bottom: 0, left: 0 }} accessibilityLayer>
              <CartesianGrid vertical={false} stroke="hsl(var(--border))" />
              <XAxis
                type="number"
                dataKey="at"
                domain={[from, to]}
                allowDataOverflow
                ticks={axis.ticks}
                tickFormatter={shown}
                interval="equidistantPreserveStart"
                minTickGap={16}
                fontSize={12}
                tickLine={false}
                axisLine={{ stroke: "hsl(var(--border))" }}
                tick={{ fill: "hsl(var(--muted-foreground))" }}
              />
              <YAxis
                fontSize={12}
                width={56}
                tickLine={false}
                axisLine={false}
                tick={{ fill: "hsl(var(--muted-foreground))" }}
                ticks={scale.ticks}
                domain={[scale.ticks[0], scale.ticks.at(-1)!]}
                interval={0}
                tickFormatter={(v: number) => fmt(v, scale.digits)}
              />
              {below && <ReferenceLine y={0} stroke="hsl(var(--muted-foreground))" strokeOpacity={0.6} />}
              <Tooltip
                isAnimationActive={false}
                cursor={{ stroke: "hsl(var(--muted-foreground))", strokeWidth: 1, strokeOpacity: 0.6 }}
                content={({ active, payload }) => {
                  const row = payload?.[0]?.payload as Row | undefined;
                  if (!active || !row) return null;
                  return (
                    <div className="rounded-md border bg-popover px-3 py-2 text-xs text-popover-foreground shadow-md">
                      <p className="mb-1 text-muted-foreground">{fmtTime(new Date(row.at))}</p>
                      {lines.map((l) => (
                        <p key={l.key} className="flex items-center gap-2">
                          <Key line={l} />
                          <span className="font-semibold tabular-nums">
                            {fmt(row[l.key] as number | null)} {unit}
                          </span>
                          <span className="text-muted-foreground">{l.name}</span>
                        </p>
                      ))}
                      {row.band && (
                        <p className="mt-1 text-muted-foreground tabular-nums">
                          {fmt(row.band[0])} – {fmt(row.band[1])} {unit}
                        </p>
                      )}
                    </div>
                  );
                }}
              />
              {lines.length === 1 && <Area dataKey="band" stroke="none" fill={color(lines[0])} fillOpacity={0.12} isAnimationActive={false} activeDot={false} />}
              {lines.map((l) => (
                <Line
                  key={l.key}
                  dataKey={l.key}
                  name={l.name}
                  type="linear"
                  stroke={color(l)}
                  strokeWidth={2}
                  strokeLinecap="round"
                  strokeLinejoin="round"
                  isAnimationActive={false}
                  activeDot={{ r: 4, stroke: "hsl(var(--card))", strokeWidth: 2 }}
                  // One that stands alone makes no line.
                  dot={({ cx, cy, index }: { cx?: number; cy?: number; index?: number }) => {
                    const at = (i: number) => rows[i]?.[l.key] ?? null;
                    const alone = index !== undefined && at(index) !== null && at(index - 1) === null && at(index + 1) === null;
                    return alone ? <circle key={index} cx={cx} cy={cy} r={2} fill={color(l)} /> : <g key={index} />;
                  }}
                />
              ))}
            </ComposedChart>
          </ResponsiveContainer>
        )}
      </div>
    </div>
  );
}
