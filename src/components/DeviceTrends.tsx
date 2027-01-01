// The course of what a device has measured: any of its metrics, over any time.
// Metrics with the same unit share a chart; different units never share an axis.
import { useEffect, useMemo, useState } from "react";
import { keepPreviousData } from "@tanstack/react-query";
import { ChevronDown } from "lucide-react";
import { trpc } from "@/providers/trpc";
import { useI18n } from "@/i18n";
import { inLanguageOfPage } from "@/i18n/server-messages";
import { TimeChart, type ChartLineOf, type ChartPoint } from "@/components/charts/TimeChart";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { DropdownMenu, DropdownMenuCheckboxItem, DropdownMenuContent, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { Input } from "@/components/ui/input";
import { localDay } from "@/lib/time";
import { metricName, metricUnit } from "@contracts/metric-names";

const HOUR = 3_600_000;
const MOST = 8;
/** About as many points as there is room for. */
const STEPS = 720;
const PRESETS = [1, 24, 168, 720] as const;
type Range = (typeof PRESETS)[number] | "own";

const nameOf = (key: string) => inLanguageOfPage(metricName(key));

/** The metrics chosen, each with its line: it keeps it for as long as it is
 *  chosen, whatever happens to the others. */
function useChosen(first: string) {
  const [chosen, setChosen] = useState<Array<{ key: string; line: number }>>([{ key: first, line: 1 }]);
  const toggle = (key: string) =>
    setChosen((now) => {
      if (now.some((c) => c.key === key)) return now.length > 1 ? now.filter((c) => c.key !== key) : now;
      if (now.length === MOST) return now;
      const taken = new Set(now.filter((c) => metricUnit(c.key) === metricUnit(key)).map((c) => c.line));
      let line = 1;
      while (taken.has(line)) line++;
      return [...now, { key, line }];
    });
  return { chosen, toggle };
}

export function DeviceTrends({ meterId, name, primary, metrics }: { meterId: number; name: string; primary: string; metrics: string[] }) {
  const { t } = useI18n();
  const { chosen, toggle } = useChosen(primary);
  const [range, setRange] = useState<Range>(24);
  const [own, setOwn] = useState(() => ({ from: localDay(), to: localDay() }));

  // The end moves on by itself, in steps: with a new one at every moment the
  // question would never be the same, and the chart never finished.
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 15_000);
    return () => clearInterval(timer);
  }, []);
  const time = useMemo(() => {
    if (range !== "own") return { from: new Date(now - range * HOUR), to: new Date(now) };
    const from = new Date(`${own.from}T00:00`);
    const end = new Date(`${own.to}T00:00`);
    end.setDate(end.getDate() + 1);
    return from < end ? { from, to: end } : null;
  }, [range, own, now]);

  const keys = chosen.map((c) => c.key);
  const series = trpc.meters.series.useQuery(
    { meterId, keys, from: time?.from ?? new Date(0), to: time?.to ?? new Date(1), steps: STEPS },
    { enabled: time !== null, placeholderData: keepPreviousData },
  );

  const charts = [...new Set(keys.map(metricUnit))].map((unit) => {
    const own = chosen.filter((c) => metricUnit(c.key) === unit);
    const lines: ChartLineOf[] = own.map((c) => ({ key: c.key, name: nameOf(c.key), color: `--line-${c.line}` }));
    const points = (series.data?.points ?? []).flatMap((p): ChartPoint[] => {
      if (own.every((c) => !p.values[c.key])) return [];
      const only = own.length === 1 ? p.values[own[0].key] : null;
      return [
        {
          at: p.ts.getTime(),
          values: Object.fromEntries(own.map((c) => [c.key, p.values[c.key]?.[0] ?? null])),
          band: only && only[1] !== null && only[2] !== null ? [only[1], only[2]] : null,
        },
      ];
    });
    return { unit, lines, points };
  });

  return (
    <Card>
      <CardHeader className="flex flex-row flex-wrap items-center justify-between gap-2">
        <CardTitle>{t.meters.history}</CardTitle>
        <div className="flex flex-wrap items-center gap-2">
          {PRESETS.map((h) => (
            <Button key={h} size="sm" variant={range === h ? "default" : "outline"} onClick={() => setRange(h)}>
              {{ 1: t.dashboard.lastHour, 24: t.dashboard.last24h, 168: t.dashboard.last7d, 720: t.dashboard.last30d }[h]}
            </Button>
          ))}
          <Button size="sm" variant={range === "own" ? "default" : "outline"} onClick={() => setRange("own")}>
            {t.meters.ownTime}
          </Button>
          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <Button size="sm" variant="outline" className="gap-1.5">
                {t.meters.chooseMetrics} <ChevronDown className="h-3.5 w-3.5" />
              </Button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end" className="max-h-80 overflow-y-auto">
              {[...new Set([...metrics, ...keys])]
                .sort((a, b) => nameOf(a).localeCompare(nameOf(b)))
                .map((key) => (
                  <DropdownMenuCheckboxItem
                    key={key}
                    checked={keys.includes(key)}
                    disabled={!keys.includes(key) && keys.length === MOST}
                    onCheckedChange={() => toggle(key)}
                    // Several are chosen one after the other.
                    onSelect={(e) => e.preventDefault()}
                  >
                    {nameOf(key)}
                    {metricUnit(key) && <span className="ml-1 text-xs text-muted-foreground">{metricUnit(key)}</span>}
                  </DropdownMenuCheckboxItem>
                ))}
            </DropdownMenuContent>
          </DropdownMenu>
        </div>
      </CardHeader>
      <CardContent className="space-y-6">
        {range === "own" && (
          <div className="flex flex-wrap items-center gap-2 text-sm">
            <Input type="date" className="w-40" aria-label={t.reports.from} value={own.from} max={own.to} onChange={(e) => e.target.value && setOwn({ ...own, from: e.target.value })} />
            –
            <Input type="date" className="w-40" aria-label={t.reports.to} value={own.to} min={own.from} onChange={(e) => e.target.value && setOwn({ ...own, to: e.target.value })} />
          </div>
        )}
        {time &&
          charts.map(({ unit, lines, points }) => (
            <div key={unit}>
              {lines.length === 1 && <p className="text-sm font-medium">{lines[0].name}</p>}
              <TimeChart
                points={points}
                lines={lines}
                unit={unit}
                from={time.from.getTime()}
                to={time.to.getTime()}
                stepMs={(series.data?.stepSec ?? 60) * 1000}
                waiting={series.isPending || series.isPlaceholderData}
                fileName={`${name} ${lines.map((l) => l.name).join(", ")}`}
              />
            </div>
          ))}
      </CardContent>
    </Card>
  );
}
