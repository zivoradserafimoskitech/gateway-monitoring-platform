import { useState } from "react";
import { Link, useParams } from "react-router";
import { serverFailed, trpc } from "@/providers/trpc";
import { ConfirmButton, ConfirmStillRunning } from "@/components/ConfirmButton";
import { isStillRunning } from "@/lib/errors";
import { useAccess } from "@/hooks/use-access";
import { useI18n } from "@/i18n";
import type { Dictionary } from "@/i18n/en";
import { inLanguageOfPage } from "@/i18n/server-messages";
import { EmptyRow, StatusBadge, fmtTime } from "@/components/shared";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import { Plus, RefreshCw } from "lucide-react";
import { toast } from "sonner";
import { DeviceDialog } from "@/components/DeviceDialog";
import { DeviceManagementCard } from "@/components/DeviceManagementCard";
import { lasting } from "@contracts/alarm-texts";
import { modelName } from "@contracts/profiles";
import NotFound from "./NotFound";

/** Where the time of the measurements is from, and what is corrected. */
function clockText(aheadSec: number | null, t: Dictionary): string {
  const g = t.gateways;
  if (aheadSec === null) return g.byArrival;
  if (aheadSec === 0) return g.byClock;
  return (aheadSec > 0 ? g.clockAhead : g.clockBehind).replace("{t}", inLanguageOfPage(lasting(Math.abs(aheadSec))));
}

export default function GatewayDetail() {
  const { id } = useParams<{ id: string }>();
  const gatewayId = Number(id);
  const { t } = useI18n();
  const { canConfigure, canOperate } = useAccess();
  const utils = trpc.useUtils();
  const detail = trpc.gateways.get.useQuery({ id: gatewayId }, { refetchInterval: 5000 });
  const [adding, setAdding] = useState(false);
  const removeMeter = trpc.meters.remove.useMutation({
    onSuccess: () => utils.gateways.get.invalidate({ id: gatewayId }),
    onError: (e) => !isStillRunning(e) && toast.error(e.message),
  });
  const readNow = trpc.gateways.readNow.useMutation({
    onSuccess: (r) => {
      utils.gateways.get.invalidate({ id: gatewayId });
      const text = t.gateways.readDone.replace("{n}", String(r.answered)).replace("{total}", String(r.parts));
      if (r.answered === r.parts) toast.success(text);
      else toast.warning(text);
    },
    onError: (e) => toast.error(e.message),
  });

  const gw = detail.data?.gateway;
  const meters = detail.data?.meters ?? [];
  const commands = detail.data?.commands ?? [];

  if (!gw && detail.error && !serverFailed(detail.error)) {
    return <NotFound hint={t.common.goneHint} back={{ to: "/gateways", label: t.nav.gateways }} />;
  }
  if (!gw) return <p className="text-sm text-muted-foreground">{t.common.loading}</p>;

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="min-w-0">
          <h1 className="flex flex-wrap items-center gap-x-3 gap-y-1 text-2xl font-bold tracking-tight">
            {gw.name} <StatusBadge status={gw.status} />
          </h1>
          <p className="text-sm text-muted-foreground">
            {gw.model} · {t.gateways.uid}: <span className="font-mono">{gw.uid}</span>
          </p>
        </div>
        {canConfigure ? (
          <Button onClick={() => setAdding(true)} className="gap-2">
            <Plus className="h-4 w-4" /> {t.devices.addDevice}
          </Button>
        ) : null}
      </div>

      <div className="grid gap-4 md:grid-cols-3">
        <Card>
          <CardHeader>
            <CardTitle className="text-sm">{t.gateways.transport}</CardTitle>
          </CardHeader>
          <CardContent className="text-sm">
            {gw.transport === "transparent" ? t.gateways.transparent : t.gateways.json}
          </CardContent>
        </Card>
        <Card>
          <CardHeader>
            <CardTitle className="text-sm">{t.gateways.uplinkTopic}</CardTitle>
          </CardHeader>
          <CardContent className="break-all font-mono text-xs">
            {gw.topicPrefix}/{gw.uid}
          </CardContent>
        </Card>
        <Card>
          <CardHeader>
            <CardTitle className="text-sm">{t.common.lastSeen}</CardTitle>
          </CardHeader>
          <CardContent className="text-sm">{gw.lastSeenAt ? fmtTime(gw.lastSeenAt) : t.common.never}</CardContent>
        </Card>
        {gw.transport === "json" && (
          <Card>
            <CardHeader>
              <CardTitle className="text-sm">{t.gateways.timeOfValues}</CardTitle>
            </CardHeader>
            <CardContent className="text-sm">{clockText(gw.clockAheadSec, t)}</CardContent>
          </Card>
        )}
        {gw.lastProblem && (
          <Card className="md:col-span-2">
            <CardHeader>
              <CardTitle className="text-sm text-amber-700 dark:text-amber-400">{t.gateways.unusable}</CardTitle>
            </CardHeader>
            <CardContent className="text-sm">
              <p>{t.gateways.problems[gw.lastProblem.reason].replace("{a}", String(gw.lastProblem.address))}</p>
              <p className="mt-1 text-xs text-muted-foreground">
                {fmtTime(new Date(gw.lastProblem.at))} · {t.gateways.bytes.replace("{n}", String(gw.lastProblem.bytes))}
              </p>
            </CardContent>
          </Card>
        )}
      </div>

      <Card>
        <CardHeader>
          <CardTitle>{t.gateways.meters}</CardTitle>
        </CardHeader>
        <CardContent className="p-0">
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>{t.common.status}</TableHead>
                <TableHead>{t.common.name}</TableHead>
                <TableHead>{t.common.model}</TableHead>
                <TableHead>{t.meters.modbusAddress}</TableHead>
                <TableHead>{t.meters.channel}</TableHead>
                <TableHead>{t.common.lastSeen}</TableHead>
                <TableHead className="text-right">{t.common.actions}</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {meters.map((m) => (
                <TableRow key={m.id}>
                  <TableCell>
                    <StatusBadge status={m.status} />
                  </TableCell>
                  <TableCell>
                    <Link to={`/meters/${m.id}`} className="font-medium text-emerald-700 hover:underline">
                      {m.name}
                    </Link>
                  </TableCell>
                  <TableCell>{modelName(m.model)}</TableCell>
                  <TableCell className="font-mono">{m.modbusAddress}</TableCell>
                  <TableCell>{m.channel}</TableCell>
                  <TableCell className="text-xs">{m.lastSeenAt ? fmtTime(m.lastSeenAt) : t.common.never}</TableCell>
                  <TableCell className="text-right">
                    <div className="flex justify-end gap-1">
                      {gw.transport === "transparent" && canOperate && (
                        <Button
                          variant="ghost"
                          size="icon"
                          title={t.gateways.readNow}
                          disabled={readNow.isPending}
                          onClick={() => readNow.mutate({ gatewayId: gw.id, meterId: m.id })}
                        >
                          <RefreshCw className="h-4 w-4 text-muted-foreground" />
                        </Button>
                      )}
                      {canConfigure ? (
                        <ConfirmButton
                          title={`${t.common.delete}: ${m.name}`}
                          description={t.meters.deleteHint}
                          disabled={removeMeter.isPending}
                          pending={removeMeter.isPending && removeMeter.variables?.id === m.id}
                          onConfirm={() => removeMeter.mutate({ id: m.id })}
                        />
                      ) : null}
                    </div>
                  </TableCell>
                </TableRow>
              ))}
              {meters.length === 0 && (
                <EmptyRow columns={7} centred>{t.common.noData}</EmptyRow>
              )}
            </TableBody>
          </Table>
        </CardContent>
      </Card>

      {/* v8/D5: firmware/config versions, heartbeat diagnostics, OTA jobs */}
      <DeviceManagementCard gatewayId={gatewayId} />

      <Card>
        <CardHeader>
          <CardTitle>{t.gateways.commandLog}</CardTitle>
        </CardHeader>
        <CardContent className="p-0">
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>{t.gateways.sentAt}</TableHead>
                <TableHead>{t.gateways.kind}</TableHead>
                <TableHead>{t.gateways.topic}</TableHead>
                <TableHead>{t.gateways.hexFrame}</TableHead>
                <TableHead>{t.common.status}</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {commands.map((c) => (
                <TableRow key={c.id}>
                  <TableCell className="text-xs">{fmtTime(c.createdAt)}</TableCell>
                  <TableCell>{c.kind}</TableCell>
                  <TableCell className="font-mono text-xs">{c.topic}</TableCell>
                  <TableCell className="font-mono text-xs">{c.payloadHex}</TableCell>
                  <TableCell>{c.status}</TableCell>
                </TableRow>
              ))}
              {commands.length === 0 && (
                <EmptyRow columns={5} centred>{t.common.noData}</EmptyRow>
              )}
            </TableBody>
          </Table>
        </CardContent>
      </Card>

      {adding && <DeviceDialog gateway={gw} onClose={() => setAdding(false)} />}

      <ConfirmStillRunning
        error={removeMeter.error}
        onClose={removeMeter.reset}
        onConfirm={() => removeMeter.variables && removeMeter.mutate({ ...removeMeter.variables, force: true })}
      />
    </div>
  );
}
