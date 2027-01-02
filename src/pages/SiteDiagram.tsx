// /sites/:id/diagram: what stands at a site, and what flows where right now.
import { keepPreviousData } from "@tanstack/react-query";
import { Link, useParams } from "react-router";
import { ArrowLeft } from "lucide-react";
import { serverFailed, trpc, type Outputs } from "@/providers/trpc";
import { useI18n } from "@/i18n";
import { fmt } from "@/components/shared";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { SingleLineDiagram, type DiagramDevice } from "@/components/diagram/SingleLineDiagram";
import { valueNow } from "@/lib/readings";
import { asDeviceType, PRIMARY_POWER_KEY } from "@contracts/devices";
import { modelName } from "@contracts/profiles";
import NotFound from "./NotFound";

const POLL_MS = 10_000;
type Device = Outputs["sites"]["devices"]["devices"][number];

export default function SiteDiagram() {
  const { id } = useParams<{ id: string }>();
  const siteId = Number(id);
  const { t } = useI18n();

  const place = trpc.sites.devices.useQuery({ id: siteId }, { refetchInterval: POLL_MS });
  const devices = place.data?.devices ?? [];
  const readings = trpc.meters.readings.useQuery(
    { meterIds: devices.map((d) => d.id) },
    { enabled: devices.length > 0, refetchInterval: POLL_MS, placeholderData: keepPreviousData },
  );
  // One that somebody has acknowledged is still there.
  const active = trpc.alarms.list.useQuery({ status: "active", limit: 200 }, { refetchInterval: POLL_MS });
  const acknowledged = trpc.alarms.list.useQuery({ status: "acknowledged", limit: 200 }, { refetchInterval: POLL_MS });

  if (!place.data && place.error && !serverFailed(place.error)) {
    return <NotFound hint={t.common.goneHint} back={{ to: "/gateways", label: t.nav.gateways }} />;
  }

  const alarmed = new Set([...(active.data ?? []), ...(acknowledged.data ?? [])].map((a) => a.meterId));
  const of = new Map((readings.data ?? []).map((r) => [r.meterId, r]));
  const value = (d: Device, key: string) => valueNow(d, of.get(d.id), key);
  const powerOf = (d: Device) => value(d, PRIMARY_POWER_KEY[asDeviceType(d.deviceType)]);

  const shown = (d: Device): DiagramDevice => {
    const soc = d.deviceType === "bess" ? value(d, "socPercent") : null;
    const today = d.deviceType === "inverter" ? value(d, "energyTodayKwh") : null;
    return {
      id: d.id,
      name: d.name,
      model: modelName(d.model),
      deviceType: d.deviceType,
      online: d.status === "online",
      alarm: alarmed.has(d.id),
      powerKw: powerOf(d),
      more: soc !== null ? `SoC ${fmt(soc, 0)} %` : today !== null ? `${t.dashboard.today} ${fmt(today, 1)} kWh` : null,
      parts: devices.filter((p) => p.partOfId === d.id).map(({ id, name }) => ({ id, name })),
    };
  };

  const grid = place.data?.grid ?? null;
  // Meters behind the grid connection measure something that is there anyway.
  const meters = devices.filter((d) => d.deviceType === "meter" && d.id !== grid?.id && d.partOfId === null);
  const sources = [...(place.data?.inverters ?? []), ...(place.data?.batteries ?? [])];
  const gridKw = grid && powerOf(grid);
  const used = gridKw === null ? null : { kw: sources.reduce((sum, d) => sum + (powerOf(d) ?? 0), gridKw), roughly: sources.some((d) => powerOf(d) === null) };
  const weather = devices.filter((d) => d.deviceType === "weather");

  return (
    <div className="space-y-6">
      <div>
        <Link to="/gateways" className="mb-1 inline-flex items-center gap-1 text-xs text-muted-foreground hover:underline">
          <ArrowLeft className="h-3 w-3" /> {t.gateways.title}
        </Link>
        <h1 className="text-2xl font-bold tracking-tight">{place.data ? `${place.data.name} — ${t.diagram.title}` : t.diagram.title}</h1>
        <p className="text-sm text-muted-foreground">
          {t.diagram.subtitle} ·{" "}
          <Link to={`/events?site=${siteId}`} className="hover:underline">
            {t.events.title}
          </Link>
        </p>
      </div>

      <Card>
        <CardHeader className="flex flex-row flex-wrap items-center justify-between gap-2">
          <CardTitle className="text-base">{t.diagram.title}</CardTitle>
          <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-xs text-muted-foreground">
            {(
              [
                ["border-emerald-600", t.common.online],
                ["border-muted-foreground/60", t.common.offline],
                ["border-red-600", t.diagram.alarmActive],
              ] as const
            ).map(([colour, label]) => (
              <span key={label} className="inline-flex items-center gap-1.5">
                <span className={`size-3 border-2 bg-card ${colour}`} /> {label}
              </span>
            ))}
          </div>
        </CardHeader>
        <CardContent>
          {!place.data ? (
            <p className="py-10 text-center text-sm text-muted-foreground">{t.common.loading}</p>
          ) : devices.length === 0 ? (
            <p className="py-10 text-center text-sm text-muted-foreground">{t.diagram.noDevices}</p>
          ) : (
            <SingleLineDiagram grid={grid && shown(grid)} branches={[...sources, ...meters].map(shown)} used={used} />
          )}
          {weather.map((d) => {
            const [sun, air] = [value(d, "irradianceWm2"), value(d, "ambientTempC")];
            return (
              <p key={d.id} className="mt-4 text-center text-sm text-muted-foreground">
                <Link to={`/meters/${d.id}`} className="font-medium hover:underline">
                  {d.name}
                </Link>
                : {[sun !== null && `${fmt(sun, 0)} W/m²`, air !== null && `${fmt(air, 1)} °C`].filter(Boolean).join(" · ") || "—"}
              </p>
            );
          })}
        </CardContent>
      </Card>
    </div>
  );
}
