import { useState } from "react";
import { Link, useParams } from "react-router";
import { serverFailed, trpc } from "@/providers/trpc";
import { ConfirmButton, ConfirmStillRunning } from "@/components/ConfirmButton";
import { isStillRunning } from "@/lib/errors";
import { useAccess } from "@/hooks/use-access";
import { useI18n } from "@/i18n";
import { StatusBadge, fmtTime } from "@/components/shared";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogFooter,
} from "@/components/ui/dialog";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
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
import { DeviceManagementCard } from "@/components/DeviceManagementCard";
import NotFound from "./NotFound";

export default function GatewayDetail() {
  const { id } = useParams<{ id: string }>();
  const gatewayId = Number(id);
  const { t } = useI18n();
  const { canConfigure, canOperate } = useAccess();
  const utils = trpc.useUtils();
  const detail = trpc.gateways.get.useQuery({ id: gatewayId }, { refetchInterval: 5000 });
  const [open, setOpen] = useState(false);
  const [name, setName] = useState("");
  // Model choices come from the device-profile catalogue, like the Devices
  // page. They used to be three hardcoded literals, so a newly imported
  // profile could not be selected here at all.
  const profiles = trpc.profiles.list.useQuery(undefined, { enabled: open });
  const [model, setModel] = useState("");
  const [addr, setAddr] = useState("1");

  const createMeter = trpc.meters.create.useMutation({
    onSuccess: () => {
      utils.gateways.get.invalidate({ id: gatewayId });
      setOpen(false);
      setName("");
      toast.success(t.common.save);
    },
    onError: (e) => toast.error(e.message),
  });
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

  // Wave 4 / C30 T1: undecodable transparent frames next to the gateway stats —
  // dropped frames are the visible signal of the "drop over guess" policy doing
  // its job (or of a misconfigured profile). Read through the API rather than
  // by scraping /metrics from the browser, which the recommended deployment
  // restricts to the monitoring system. Counters only: a per-minute rate needs
  // cross-render memory, and rates belong in the monitoring system that already
  // scrapes /metrics, not in hand-rolled component state.
  const c30Query = trpc.diagnostics.c30Undecodable.useQuery(undefined, {
    enabled: gw?.transport === "transparent",
    refetchInterval: 15_000,
  });
  const c30Stats = c30Query.data ?? null;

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
          <Button onClick={() => setOpen(true)} className="gap-2">
            <Plus className="h-4 w-4" /> {t.meters.addMeter}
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
        {gw.transport === "transparent" && c30Stats && (
          <Card>
            <CardHeader>
              <CardTitle className="text-sm">{t.gateways.c30Undecodable}</CardTitle>
            </CardHeader>
            <CardContent className="text-sm">
              <div>
                <span className={c30Stats.total > 0 ? "font-semibold text-amber-600" : ""}>{c30Stats.total}</span>
              </div>
              <div className="mt-1 text-xs text-muted-foreground" title={t.gateways.c30UndecodableHint}>
                {(["ambiguous", "no_match", "span_too_wide"] as const)
                  .filter((r) => (c30Stats.byReason[r] ?? 0) > 0)
                  .map((r) => {
                    const label =
                      r === "ambiguous"
                        ? t.gateways.c30ReasonAmbiguous
                        : r === "no_match"
                          ? t.gateways.c30ReasonNoMatch
                          : t.gateways.c30ReasonSpanTooWide;
                    return `${label}: ${c30Stats.byReason[r]}`;
                  })
                  .join(" · ") || t.gateways.c30UndecodableHint}
              </div>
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
                  <TableCell>{m.model}</TableCell>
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
                <TableRow>
                  <TableCell colSpan={7} className="py-10 text-center text-sm text-muted-foreground">
                    {t.common.noData}
                  </TableCell>
                </TableRow>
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
                <TableRow>
                  <TableCell colSpan={5} className="py-8 text-center text-sm text-muted-foreground">
                    {t.common.noData}
                  </TableCell>
                </TableRow>
              )}
            </TableBody>
          </Table>
        </CardContent>
      </Card>

      <Dialog open={open} onOpenChange={setOpen}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>{t.meters.addMeter}</DialogTitle>
          </DialogHeader>
          <div className="space-y-4">
            <div className="space-y-2">
              <Label>{t.common.name}</Label>
              <Input value={name} onChange={(e) => setName(e.target.value)} placeholder="Main incomer" />
            </div>
            <div className="grid grid-cols-2 gap-4">
              <div className="space-y-2">
                <Label>{t.common.model}</Label>
                <Select value={model} onValueChange={setModel}>
                  <SelectTrigger>
                    <SelectValue placeholder={t.devices.profile} />
                  </SelectTrigger>
                  <SelectContent className="max-h-72">
                    {(profiles.data ?? []).map((p) => (
                      <SelectItem key={p.model} value={p.model}>
                        <span className="font-medium">{p.brand ?? ""}</span> {p.label}
                        <span className="ml-2 text-xs text-muted-foreground">
                          {p.deviceType} · {p.protocol}
                        </span>
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </div>
              <div className="space-y-2">
                <Label>{t.meters.modbusAddress}</Label>
                <Input
                  type="number"
                  min={1}
                  max={247}
                  value={addr}
                  onChange={(e) => setAddr(e.target.value)}
                />
              </div>
            </div>
          </div>
          <DialogFooter>
            <Button variant="outline" onClick={() => setOpen(false)}>
              {t.common.cancel}
            </Button>
            <Button
              disabled={!name.trim() || !model || createMeter.isPending}
              onClick={() =>
                createMeter.mutate({
                  gatewayId: gw.id,
                  name: name.trim(),
                  model,
                  modbusAddress: Number(addr),
                  channel: 1,
                })
              }
            >
              {t.common.save}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <ConfirmStillRunning
        error={removeMeter.error}
        onClose={removeMeter.reset}
        onConfirm={() => removeMeter.variables && removeMeter.mutate({ ...removeMeter.variables, force: true })}
      />
    </div>
  );
}
