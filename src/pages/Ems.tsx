// EMS control center: what the controller is doing now and has done, over all
// devices; what holds for a site or for the whole organisation; and below, the
// settings of one battery.
import { useState } from "react";
import { Link } from "react-router";
import { trpc } from "@/providers/trpc";
import { useI18n } from "@/i18n";
import { fmt, fmtTime } from "@/components/shared";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { ExternalLink } from "lucide-react";
import { sourceOf } from "@contracts/ems";
import { BatteryHealthCard } from "@/components/ems/BatteryHealthCard";
import { EmsPanel } from "@/components/ems/EmsPanel";
import { EmsPlanCard } from "@/components/ems/EmsPlanCard";
import { GridLimitCard } from "@/components/ems/GridLimitCard";
import { OptimizerCard } from "@/components/ems/OptimizerCard";
import { SourceBadge } from "@/components/ems/parts";
import { StateCard } from "@/components/ems/StateCard";
import { TariffCard } from "@/components/ems/TariffCard";

export default function Ems() {
  const { t } = useI18n();
  const meters = trpc.meters.list.useQuery();
  // Fleet feed: no meterId → all org devices (router scopes via org meter ids).
  const autoCommands = trpc.ems.autoCommands.useQuery({ limit: 20 }, { refetchInterval: 10000 });

  const bessMeters = (meters.data ?? []).filter((m) => m.deviceType === "bess");
  const [selected, setSelected] = useState<number | null>(null);
  const meterId = selected ?? bessMeters[0]?.id ?? null;
  const meterName = (id: number | null) => (id !== null && (meters.data ?? []).find((m) => m.id === id)?.name) || `#${id ?? "?"}`;

  const rows = autoCommands.data ?? [];

  return (
    <div className="space-y-6">
      <div>
        <h1 className="text-2xl font-bold tracking-tight">{t.emsPage.title}</h1>
        <p className="text-sm text-muted-foreground">{t.emsPage.subtitle}</p>
      </div>

      <StateCard />

      {/* §9.2: the connection limit outranks every other EMS decision, so it
          sits above them on the page as well as in the controller. */}
      <GridLimitCard />
      {/* §9.5: fleet-wide, above the per-device panels — wear is a property of
          the asset register, not of whichever battery happens to be selected. */}
      <BatteryHealthCard />
      {/* §9.3: prices and the planner that uses them. Fleet-wide like the
          health card — a tariff is a property of the contract, not of whichever
          battery happens to be selected below. */}
      <TariffCard />
      <OptimizerCard />

      {/* ── Fleet commands (all org devices, live) ── */}
      <Card>
        <CardHeader>
          <CardTitle className="flex items-center gap-2 text-base">
            {t.emsPage.fleetCommands}
            <span className="flex items-center gap-1.5 rounded bg-emerald-50 px-1.5 py-0.5 text-xs font-medium text-emerald-700">
              <span className="relative flex h-2 w-2">
                <span className="absolute inline-flex h-full w-full animate-ping rounded-full bg-emerald-400 opacity-75" />
                <span className="relative inline-flex h-2 w-2 rounded-full bg-emerald-500" />
              </span>
              {t.emsPage.live}
            </span>
          </CardTitle>
        </CardHeader>
        <CardContent>
          {rows.length === 0 ? (
            <p className="text-sm text-muted-foreground">{t.common.noData}</p>
          ) : (
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>{t.emsPlan.time}</TableHead>
                  <TableHead>{t.emsPage.meter}</TableHead>
                  <TableHead>{t.emsPage.colKey}</TableHead>
                  <TableHead className="text-right">{t.emsPage.colKw}</TableHead>
                  <TableHead>{t.emsPage.colResult}</TableHead>
                  <TableHead>{t.emsPage.colOrigin}</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {rows.map((c) => (
                    <TableRow key={c.id}>
                      <TableCell className="whitespace-nowrap text-xs text-muted-foreground">{fmtTime(c.createdAt)}</TableCell>
                      <TableCell className="text-sm font-medium">{meterName(c.meterId)}</TableCell>
                      <TableCell className="font-mono text-xs">{c.controlKey}</TableCell>
                      <TableCell className="text-right font-mono text-xs">{fmt(c.controlValue, 1)}</TableCell>
                      <TableCell className="max-w-64 truncate text-xs text-muted-foreground" title={c.result ?? undefined}>
                        {c.result ?? "—"}
                      </TableCell>
                      <TableCell>
                        <SourceBadge source={sourceOf(c.origin)} />
                      </TableCell>
                    </TableRow>
                ))}
              </TableBody>
            </Table>
          )}
        </CardContent>
      </Card>

      {/* ── Per-device section ── */}
      {bessMeters.length === 0 ? (
        <Card>
          <CardContent className="py-6">
            <p className="text-sm text-muted-foreground">{t.emsPage.noBess}</p>
          </CardContent>
        </Card>
      ) : (
        meterId !== null && (
          <>
            <div className="flex flex-wrap items-center gap-3">
              <span className="text-sm font-medium text-muted-foreground">{t.emsPage.selectMeter}</span>
              <Select value={String(meterId)} onValueChange={(v) => setSelected(Number(v))}>
                <SelectTrigger className="w-64">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {bessMeters.map((m) => (
                    <SelectItem key={m.id} value={String(m.id)}>
                      {m.name} (#{m.id})
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
              <Button variant="ghost" size="sm" asChild>
                <Link to={`/meters/${meterId}`}>
                  <ExternalLink className="h-3.5 w-3.5" /> {t.emsPage.openMeter}
                </Link>
              </Button>
            </div>
            <EmsPanel key={meterId} meterId={meterId} deviceType="bess" />
            <EmsPlanCard meterId={meterId} />
          </>
        )
      )}
    </div>
  );
}
