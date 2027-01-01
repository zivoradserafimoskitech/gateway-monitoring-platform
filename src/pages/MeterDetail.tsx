import { useState } from "react";
import { Link, useNavigate, useParams } from "react-router";
import { serverFailed, trpc } from "@/providers/trpc";
import { useAccess } from "@/hooks/use-access";
import { useI18n } from "@/i18n";
import { StatusBadge, DeviceTypeBadge, fmt, fmtTime } from "@/components/shared";
import { ConfirmButton, ConfirmStillRunning } from "@/components/ConfirmButton";
import { DeviceDialog } from "@/components/DeviceDialog";
import { isStillRunning } from "@/lib/errors";
import { isOld } from "@/lib/readings";
import { ControlPanel } from "@/components/ControlPanel";
import { EmsPanel } from "@/components/ems/EmsPanel";
import { EmsPlanCard } from "@/components/ems/EmsPlanCard";
import { DeviceTrends } from "@/components/DeviceTrends";
import { inLanguageOfPage } from "@/i18n/server-messages";
import { asDeviceType, PRIMARY_POWER_KEY } from "@contracts/devices";
import { metricName, metricUnit } from "@contracts/metric-names";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { ArrowLeft, Pencil } from "lucide-react";
import { toast } from "sonner";
import { modelName } from "@contracts/profiles";
import NotFound from "./NotFound";

export default function MeterDetail() {
  const { id } = useParams<{ id: string }>();
  const meterId = Number(id);
  const { t } = useI18n();

  const { canConfigure } = useAccess();
  const navigate = useNavigate();
  const utils = trpc.useUtils();
  const detail = trpc.meters.get.useQuery({ id: meterId }, { refetchInterval: 10000 });
  const meter = detail.data;
  const [editing, setEditing] = useState(false);
  const remove = trpc.meters.remove.useMutation({
    onSuccess: () => {
      void utils.meters.list.invalidate();
      void navigate("/meters");
    },
    onError: (e) => !isStillRunning(e) && toast.error(e.message),
  });
  const readings = trpc.meters.readings.useQuery({ meterIds: [meterId] }, { refetchInterval: 5000 });

  // Wave 4 / C30 T3: values dropped by the profile's plausibility bounds — a
  // wrong scale shows up here as a spike instead of silently stored bad data.
  // Read through the API, not by scraping /metrics from the browser: the
  // recommended deployment restricts that endpoint to the monitoring system.
  // Counters only: a per-minute rate needs cross-render memory, and rates
  // belong in the monitoring system that already scrapes /metrics.
  const rejections = trpc.diagnostics.telemetryRejections.useQuery(undefined, {
    refetchInterval: 15_000,
  });
  const rejected = rejections.data
    ? {
        total: rejections.data.rejected,
        byKey: Object.fromEntries(
          Object.entries(rejections.data.byKey).map(([k, v]) => [k, v.rejected]),
        ),
      }
    : null;

  if (!meter && detail.error && !serverFailed(detail.error)) {
    return <NotFound hint={t.common.goneHint} back={{ to: "/meters", label: t.nav.meters }} />;
  }
  if (!meter) return <p className="text-sm text-muted-foreground">{t.common.loading}</p>;
  const last = readings.data?.[0];
  const vals: Record<string, number> = last?.values ?? {};
  const deviceType = asDeviceType(meter.deviceType);
  const is3ph = meter.phases === "three";
  const g = (k: string): number | undefined => vals[k];
  const phases = (key: string) => [1, 2, 3].map((n) => fmt(g(`${key}L${n}`), 1)).join(" / ");

  const meterTiles: { label: string; value: string; unit: string }[] = [
    ...(is3ph
      ? [
          { label: `${t.meters.voltage} L1/L2/L3`, value: phases("voltage"), unit: "V" },
          { label: `${t.meters.current} L1/L2/L3`, value: phases("current"), unit: "A" },
        ]
      : [
          { label: t.meters.voltage, value: fmt(g("voltageL1"), 1), unit: "V" },
          { label: t.meters.current, value: fmt(g("currentL1"), 1), unit: "A" },
        ]),
    { label: t.meters.activePower, value: fmt(g("activePowerKw")), unit: "kW" },
    { label: t.meters.reactivePower, value: fmt(g("reactivePowerKvar")), unit: "kvar" },
    { label: t.meters.apparentPower, value: fmt(g("apparentPowerKva")), unit: "kVA" },
    { label: t.meters.powerFactor, value: fmt(g("powerFactor"), 3), unit: "" },
    { label: t.meters.frequency, value: fmt(g("frequencyHz"), 2), unit: "Hz" },
    { label: t.meters.energyImport, value: fmt(g("energyImportKwh"), 1), unit: "kWh" },
    { label: t.meters.energyExport, value: fmt(g("energyExportKwh"), 1), unit: "kWh" },
    { label: t.meters.demand, value: fmt(g("demandKw")), unit: "kW" },
  ];

  const inverterTiles = [
    { label: t.meters.activePower, value: fmt(g("activePowerKw")), unit: "kW" },
    { label: "DC " + t.meters.activePower, value: fmt(g("dcPowerKw")), unit: "kW" },
    { label: `${t.devices.dcSide} 1 (V/A)`, value: g("dcVoltageMppt1") !== undefined ? `${fmt(g("dcVoltageMppt1"), 0)} / ${fmt(g("dcCurrentMppt1"), 1)}` : "—", unit: "" },
    { label: `${t.devices.dcSide} 2 (V/A)`, value: g("dcVoltageMppt2") !== undefined ? `${fmt(g("dcVoltageMppt2"), 0)} / ${fmt(g("dcCurrentMppt2"), 1)}` : "—", unit: "" },
    { label: t.devices.energyToday, value: fmt(g("energyTodayKwh"), 1), unit: "kWh" },
    { label: t.devices.energyTotal, value: fmt(g("energyTotalKwh"), 0), unit: "kWh" },
    { label: t.meters.frequency, value: fmt(g("frequencyHz"), 2), unit: "Hz" },
    { label: t.devices.heatsink + " °C", value: fmt(g("heatsinkTempC"), 1), unit: "°C" },
    { label: t.devices.status, value: fmt(g("statusCode"), 0), unit: "" },
    { label: t.devices.fault, value: fmt(g("faultCode"), 0), unit: "" },
  ];

  const battP = g("batteryPowerKw");
  const battState = battP === undefined ? null : battP > 0.05 ? t.devices.discharging : battP < -0.05 ? t.devices.charging : t.devices.idle;
  const bessTiles = [
    { label: t.devices.soc, value: fmt(g("socPercent"), 1), unit: "%" },
    { label: t.devices.soh, value: fmt(g("sohPercent"), 1), unit: "%" },
    { label: battState ? `${t.devices.batteryPower} (${battState})` : t.devices.batteryPower, value: fmt(battP), unit: "kW" },
    { label: `${t.meters.voltage} / ${t.meters.current}`, value: g("batteryVoltageV") !== undefined ? `${fmt(g("batteryVoltageV"), 1)} V / ${fmt(g("batteryCurrentA"), 1)} A` : "—", unit: "" },
    { label: t.devices.cellTemps, value: g("cellTempMinC") !== undefined ? `${fmt(g("cellTempMinC"), 1)} / ${fmt(g("cellTempMaxC"), 1)}` : "—", unit: "°C" },
    { label: t.devices.cycles, value: fmt(g("cyclesCount"), 0), unit: "" },
    { label: `${t.devices.energyTotal} ↓`, value: fmt(g("dischargeEnergyTotalKwh"), 0), unit: "kWh" },
    { label: `${t.devices.energyTotal} ↑`, value: fmt(g("chargeEnergyTotalKwh"), 0), unit: "kWh" },
    { label: t.devices.fault, value: fmt(g("faultCode"), 0), unit: "" },
  ];

  const weatherTiles = ["irradianceWm2", "ambientTempC", "moduleTempC", "windSpeedMs"].map((key) => ({
    label: inLanguageOfPage(metricName(key)),
    value: fmt(g(key), 1),
    unit: metricUnit(key),
  }));
  const tiles = { meter: meterTiles, inverter: inverterTiles, bess: bessTiles, weather: weatherTiles }[deviceType];

  // Everything that it reports, whatever its kind.
  const allRows = Object.keys(vals)
    .map((key) => ({ key, name: inLanguageOfPage(metricName(key)) }))
    .sort((a, b) => a.name.localeCompare(b.name));

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0">
          <Link to="/meters" className="mb-1 inline-flex items-center gap-1 text-xs text-muted-foreground hover:underline">
            <ArrowLeft className="h-3 w-3" /> {t.meters.title}
          </Link>
          <h1 className="flex flex-wrap items-center gap-x-3 gap-y-1 text-2xl font-bold tracking-tight">
            {meter.name} <StatusBadge status={meter.status} /> <DeviceTypeBadge type={deviceType} />
          </h1>
          <p className="text-sm text-muted-foreground">
            {meter.brand ? `${meter.brand} · ` : ""}
            {modelName(meter.model)} ·{" "}
            {meter.host
              ? `${meter.host}:${meter.port ?? 502} · unit ${meter.unitId ?? 1}`
              : `${meter.gatewayName} · ${t.meters.modbusAddress} ${meter.modbusAddress}`}
            {meter.siteName ? ` · ${meter.siteName}` : ""}
            {last?.ts ? ` · ${t.meters.updatedAt} ${fmtTime(last.ts)}` : ""}
          </p>
        </div>
        {canConfigure && (
          <div className="flex items-center gap-1">
            <Button variant="outline" size="sm" className="gap-2" onClick={() => setEditing(true)}>
              <Pencil className="h-4 w-4" /> {t.common.edit}
            </Button>
            <ConfirmButton
              title={`${t.common.delete}: ${meter.name}`}
              description={t.meters.deleteHint}
              pending={remove.isPending}
              onConfirm={() => remove.mutate({ id: meter.id })}
            />
          </div>
        )}
      </div>

      <div className="grid grid-cols-2 gap-3 sm:gap-4 lg:grid-cols-5">
        {tiles.map((tile) => (
          <Card key={tile.label} className="gap-1.5 py-4">
            <CardHeader className="px-4">
              <CardTitle className="text-xs font-medium text-muted-foreground">{tile.label}</CardTitle>
            </CardHeader>
            <CardContent className="px-4">
              <div className="text-xl font-semibold">
                {tile.value} <span className="text-xs font-normal text-muted-foreground">{tile.unit}</span>
              </div>
            </CardContent>
          </Card>
        ))}
      </div>

      {rejected && rejected.total > 0 && (
        <Card>
          <CardHeader className="pb-1 pt-4">
            <CardTitle className="text-xs font-medium text-amber-600">{t.meters.rejectedValues}</CardTitle>
          </CardHeader>
          <CardContent className="pb-4 text-sm" title={t.meters.rejectedValuesHint}>
            <span className="font-semibold text-amber-600">{rejected.total}</span>
            <span className="ml-2 text-xs text-muted-foreground">
              {Object.entries(rejected.byKey)
                .sort(([, a], [, b]) => b - a)
                .slice(0, 6)
                .map(([k, n]) => `${k}: ${n}`)
                .join(" · ")}
            </span>
          </CardContent>
        </Card>
      )}

      {/* v7/C12: active control — renders only when the model has a writable whitelist */}
      <ControlPanel meterId={meterId} />

      {/* v8/D1: EMS automation — renders only for BESS-type devices */}
      <EmsPanel meterId={meterId} deviceType={deviceType} />

      {/* v9.1: optimizer-pushed EMS plan (Contract A) — visible for BESS devices */}
      {deviceType === "bess" && <EmsPlanCard meterId={meterId} />}

      {allRows.length > 0 && (
        <Card>
          <CardHeader>
            <CardTitle>{t.devices.allValues}</CardTitle>
          </CardHeader>
          <CardContent>
            <div className="grid gap-x-8 gap-y-1 text-sm sm:grid-cols-2 md:grid-cols-3 xl:grid-cols-4">
              {allRows.map(({ key, name }) => {
                const old = isOld(last!, key); // then it is shown with its time
                return (
                  <div key={key} className="flex justify-between gap-2 border-b border-border py-1">
                    <span className="min-w-0 truncate text-muted-foreground" title={`${name} (${key})`}>
                      {name}
                    </span>
                    <span className={old ? "text-right text-muted-foreground" : "text-right font-medium"}>
                      {fmt(vals[key])} <span className="text-xs font-normal text-muted-foreground">{metricUnit(key)}</span>
                      {old && <span className="block text-xs">{fmtTime(new Date(last!.times[key]))}</span>}
                    </span>
                  </div>
                );
              })}
            </div>
          </CardContent>
        </Card>
      )}

      <DeviceTrends key={meterId} meterId={meterId} name={meter.name} primary={PRIMARY_POWER_KEY[deviceType]} metrics={Object.keys(vals)} />

      {editing && <DeviceDialog device={meter} onClose={() => setEditing(false)} />}
      <ConfirmStillRunning
        error={remove.error}
        onClose={remove.reset}
        onConfirm={() => remove.variables && remove.mutate({ ...remove.variables, force: true })}
      />
    </div>
  );
}
