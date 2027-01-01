import { useMemo, useState } from "react";
import { keepPreviousData } from "@tanstack/react-query";
import { Link } from "react-router";
import { trpc, type Outputs } from "@/providers/trpc";
import { useI18n } from "@/i18n";
import { inLanguageOfPage } from "@/i18n/server-messages";
import { StatCard, SeverityBadge, fmt, fmtTime } from "@/components/shared";
import { TimeChart, type ChartLineOf } from "@/components/charts/TimeChart";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { browserTimezone } from "@/lib/time";
import { BatteryCharging, BellRing, Factory, Gauge, Network, Radio, Sun, UtilityPole } from "lucide-react";

const HOUR = 3_600_000;
type Hours = 1 | 24 | 168 | 720;
type Overview = Outputs["dashboard"]["overview"];

export default function Dashboard() {
  const { t } = useI18n();
  const d = t.dashboard;
  const [hours, setHours] = useState<Hours>(24);
  const overview = trpc.dashboard.overview.useQuery({ timezone: browserTimezone() }, { refetchInterval: 5000 });
  const trend = trpc.dashboard.powerTrend.useQuery({ hours }, { refetchInterval: 15000, placeholderData: keepPreviousData });
  const recent = trpc.dashboard.recentAlarms.useQuery(undefined, { refetchInterval: 10000 });
  const sites = trpc.sites.list.useQuery();
  const o = overview.data;

  const points = useMemo(
    () => (trend.data?.points ?? []).map((p) => ({ at: p.ts.getTime(), values: { grid: p.gridKw, pv: p.pvKw, battery: p.batteryKw } })),
    [trend.data],
  );
  const lines: ChartLineOf[] = [
    ...(o?.grid ? [{ key: "grid", name: d.grid, color: "--line-1" }] : []),
    ...(o?.pv ? [{ key: "pv", name: d.pv, color: "--line-2" }] : []),
    ...(o?.battery ? [{ key: "battery", name: d.battery, color: "--line-3" }] : []),
  ];

  return (
    <div className="space-y-6">
      <h1 className="text-2xl font-bold tracking-tight">{d.title}</h1>

      <div className="grid grid-cols-2 gap-3 sm:gap-4 lg:grid-cols-4">
        {o && <EnergyTiles now={o} />}
        <StatCard title={d.gatewaysOnline} value={`${o?.gatewaysOnline ?? 0} / ${o?.gatewaysTotal ?? 0}`} icon={Radio} />
        <StatCard title={d.metersOnline} value={`${o?.metersOnline ?? 0} / ${o?.metersTotal ?? 0}`} icon={Gauge} />
        <StatCard title={d.activeAlarms} value={o?.activeAlarms ?? 0} icon={BellRing} />
      </div>
      {o && o.sitesWithoutGridMeter.length > 0 && (
        <p className="text-sm text-muted-foreground">{d.noGridMeter.replace("{sites}", o.sitesWithoutGridMeter.map((s) => s.name).join(", "))}</p>
      )}

      {lines.length > 0 && (
        <Card>
          <CardHeader className="flex flex-row flex-wrap items-center justify-between gap-2">
            <CardTitle>{d.powerTrend}</CardTitle>
            <div className="flex flex-wrap gap-2">
              {([[1, d.lastHour], [24, d.last24h], [168, d.last7d], [720, d.last30d]] as const).map(([value, label]) => (
                <Button key={value} size="sm" variant={hours === value ? "default" : "outline"} onClick={() => setHours(value)}>
                  {label}
                </Button>
              ))}
            </div>
          </CardHeader>
          <CardContent>
            <TimeChart
              points={points}
              lines={lines}
              unit="kW"
              from={trend.data?.from.getTime() ?? 0}
              to={trend.data?.to.getTime() ?? HOUR}
              stepMs={trend.data?.stepMs ?? 60_000}
              waiting={trend.isPending || trend.isPlaceholderData}
              fileName={`power-${hours}h`}
            />
            <p className="mt-2 text-xs text-muted-foreground">{d.signs}</p>
          </CardContent>
        </Card>
      )}

      {(sites.data ?? []).length > 0 && (
        <Card>
          <CardHeader>
            <CardTitle>{t.common.sites}</CardTitle>
          </CardHeader>
          <CardContent>
            <ul className="divide-y">
              {(sites.data ?? []).map((s) => (
                <li key={s.id} className="flex items-center justify-between py-3">
                  <p className="text-sm font-medium">{s.name}</p>
                  <Button variant="ghost" size="sm" asChild title={t.dashboardExtra.openDiagramHint}>
                    <Link to={`/sites/${s.id}/diagram`} className="gap-2">
                      <Network className="h-4 w-4" /> {t.dashboardExtra.openDiagram}
                    </Link>
                  </Button>
                </li>
              ))}
            </ul>
          </CardContent>
        </Card>
      )}

      <Card>
        <CardHeader>
          <CardTitle>{d.recentAlarms}</CardTitle>
        </CardHeader>
        <CardContent>
          {(recent.data ?? []).length === 0 ? (
            <p className="py-6 text-center text-sm text-muted-foreground">{d.noAlarms}</p>
          ) : (
            <ul className="divide-y">
              {(recent.data ?? []).map((a) => (
                <li key={a.id} className="flex items-center justify-between gap-3 py-3">
                  <div>
                    <p className="text-sm font-medium">{inLanguageOfPage(a.message)}</p>
                    <p className="text-xs text-muted-foreground">
                      {(a.meterId !== null ? a.meterName : a.gatewayName) ?? "—"} · {fmtTime(a.triggeredAt)}
                    </p>
                  </div>
                  <SeverityBadge severity={a.severity} />
                </li>
              ))}
            </ul>
          )}
        </CardContent>
      </Card>
    </div>
  );
}

/** The power of each kind of device, which way it flows, and today's energy.
 *  What there is not of any, is not shown. */
function EnergyTiles({ now: { grid, pv, battery, used } }: { now: Overview }) {
  const { t } = useI18n();
  const d = t.dashboard;
  const kw = (value: number | null) => (value === null ? "—" : fmt(Math.abs(value), 1));
  const way = (value: number | null, out: string, back: string) => (value === null || Math.abs(value) < 0.05 ? null : value > 0 ? out : back);
  const kwh = (label: string, value: number | null) => (value === null ? null : `${label} ${fmt(value, 1)} kWh`.trim());
  const hint = (flow: string | null, ...today: Array<string | null>) => {
    const sums = today.filter(Boolean).join(", ");
    return [flow, sums && `${d.today}: ${sums}`].filter(Boolean).join(" · ") || undefined;
  };
  return (
    <>
      {grid && (
        <StatCard
          title={d.grid}
          value={kw(grid.kw)}
          unit="kW"
          icon={UtilityPole}
          hint={hint(way(grid.kw, d.fromGrid, d.toGrid), kwh(d.taken, grid.importKwh), kwh(d.given, grid.exportKwh))}
        />
      )}
      {pv && <StatCard title={d.pv} value={kw(pv.kw)} unit="kW" icon={Sun} hint={hint(null, kwh(d.produced, pv.producedKwh))} />}
      {battery && (
        <StatCard
          title={d.battery}
          value={kw(battery.kw)}
          unit="kW"
          icon={BatteryCharging}
          hint={hint(way(battery.kw, d.discharging, d.charging), kwh(d.charged, battery.chargedKwh), kwh(d.discharged, battery.dischargedKwh))}
        />
      )}
      {used && (
        <StatCard
          title={d.used}
          value={`${used.roughly && used.kw !== null ? "≈ " : ""}${kw(used.kw)}`}
          unit="kW"
          icon={Factory}
          hint={[hint(null, kwh(used.roughly ? "≈" : "", used.kwh)), used.roughly ? `${d.roughly}.` : ""].filter(Boolean).join(". ")}
        />
      )}
    </>
  );
}
