import { useState } from "react";
import { Link, useNavigate, useParams } from "react-router";
import { serverFailed, trpc } from "@/providers/trpc";
import { useAccess } from "@/hooks/use-access";
import { useI18n } from "@/i18n";
import { StatusBadge, DeviceTypeBadge, fmtTime } from "@/components/shared";
import { ConfirmButton, ConfirmStillRunning } from "@/components/ConfirmButton";
import { DeviceDialog } from "@/components/DeviceDialog";
import { isStillRunning } from "@/lib/errors";
import { ControlPanel } from "@/components/ControlPanel";
import { EmsPanel } from "@/components/ems/EmsPanel";
import { EmsPlanCard } from "@/components/ems/EmsPlanCard";
import { DeviceTrends } from "@/components/DeviceTrends";
import { DeviceValues } from "@/components/DeviceValues";
import { asDeviceType, PRIMARY_POWER_KEY } from "@contracts/devices";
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
  const deviceType = asDeviceType(meter.deviceType);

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

      {last && (last.ts === null ? <p className="text-sm text-muted-foreground">{t.devices.nothingYet}</p> : <DeviceValues type={deviceType} reading={last} />)}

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

      <DeviceTrends key={meterId} meterId={meterId} name={meter.name} primary={PRIMARY_POWER_KEY[deviceType]} metrics={Object.keys(last?.values ?? {})} />

      {editing && <DeviceDialog device={meter} onClose={() => setEditing(false)} />}
      <ConfirmStillRunning
        error={remove.error}
        onClose={remove.reset}
        onConfirm={() => remove.variables && remove.mutate({ ...remove.variables, force: true })}
      />
    </div>
  );
}
