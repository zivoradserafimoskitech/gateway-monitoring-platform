// Adding a device and changing one, with the same fields. How a device is
// reached cannot change afterwards, only the address there.
import { useState } from "react";
import { toast } from "sonner";
import { trpc, type Outputs } from "@/providers/trpc";
import { useAccess } from "@/hooks/use-access";
import { useI18n } from "@/i18n";
import { inLanguageOfPage } from "@/i18n/server-messages";
import { isStillRunning } from "@/lib/errors";
import { readWhole } from "@/lib/number";
import { LEAST_INTERVAL_SEC } from "@contracts/devices";
import { ConfirmStillRunning } from "@/components/ConfirmButton";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Tabs, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { Loader2 } from "lucide-react";

const NONE = "none";

export function DeviceDialog({
  device,
  gateway,
  onClose,
}: {
  /** The device to change; without it one is added. */
  device?: Outputs["meters"]["get"];
  /** Behind which gateway it is added, when the page says so. */
  gateway?: { id: number; transport: string; orgId: number | null };
  onClose: () => void;
}) {
  const { t } = useI18n();
  const d = t.devices;
  const { wholePlatform } = useAccess();
  const utils = trpc.useUtils();
  const profiles = trpc.profiles.list.useQuery();
  const sites = trpc.sites.list.useQuery();
  const gateways = trpc.gateways.list.useQuery(undefined, { enabled: !device && !gateway });
  const devices = trpc.meters.list.useQuery();

  const [model, setModel] = useState(device?.model ?? "");
  const [name, setName] = useState(device?.name ?? "");
  const [siteId, setSiteId] = useState(device?.siteId ? String(device.siteId) : NONE);
  const [partOfId, setPartOfId] = useState(device?.partOfId ? String(device.partOfId) : NONE);
  const [conn, setConn] = useState<"bus" | "tcp">((device ? device.host !== null : gateway?.transport === "tcp") ? "tcp" : "bus");
  const [gatewayId, setGatewayId] = useState(gateway && gateway.transport !== "tcp" ? String(gateway.id) : "");
  const [address, setAddress] = useState(String(device?.modbusAddress ?? 1));
  const [host, setHost] = useState(device?.host ?? "");
  const [port, setPort] = useState(String(device?.port ?? 502));
  const [unitId, setUnitId] = useState(String(device?.unitId ?? 1));
  const [interval, setInterval] = useState(String(device?.pollIntervalSec ?? 60));

  const net = { host: host.trim().toLowerCase(), port: readWhole(port, 1, 65535), unitId: readWhole(unitId, 0, 255) };
  const modbusAddress = readWhole(address, 1, 247);
  const least = LEAST_INTERVAL_SEC[conn === "tcp" ? "network" : "gateway"];
  const pollIntervalSec = readWhole(interval, least, 3600);
  const reachable = conn === "tcp" ? net.host !== "" && net.port !== null && net.unitId !== null : modbusAddress !== null && (device !== undefined || gatewayId !== "");
  const profile = (profiles.data ?? []).find((p) => p.model === model);

  // An organisation's own profiles are for its own devices.
  const behind = gateway ?? (gateways.data ?? []).find((g) => String(g.id) === gatewayId);
  const site = (sites.data ?? []).find((s) => String(s.id) === siteId);
  const orgId = device ? device.orgId : conn === "bus" ? behind?.orgId : site?.orgId;
  const choices = (profiles.data ?? []).filter((p) => p.orgId === null || orgId === undefined || p.orgId === orgId);
  const sitesThere = (sites.data ?? []).filter((s) => !(device || (conn === "bus" && behind)) || s.orgId === orgId);
  // What is a part has no parts of its own.
  const wholes = (devices.data ?? []).filter((m) => m.orgId === orgId && m.id !== device?.id && m.partOfId === null);
  const hasParts = (devices.data ?? []).some((m) => m.partOfId !== null && m.partOfId === device?.id);

  const saved = (text: string) => {
    void utils.invalidate();
    toast.success(text);
    onClose();
  };
  const create = trpc.meters.create.useMutation({ onSuccess: () => saved(d.deviceCreated), onError: (e) => toast.error(e.message) });
  const update = trpc.meters.update.useMutation({
    onSuccess: () => saved(t.common.saved),
    onError: (e) => !isStillRunning(e) && toast.error(e.message),
  });
  const test = trpc.meters.testConnection.useMutation();

  const title = name.trim() || (profile ? [profile.brand, profile.name].filter(Boolean).join(" ") : "");
  const fields = {
    name: title,
    model,
    siteId: siteId === NONE ? null : Number(siteId),
    partOfId: partOfId === NONE ? null : Number(partOfId),
    pollIntervalSec: pollIntervalSec ?? undefined,
    ...(conn === "tcp" ? { host: net.host, port: net.port ?? undefined, unitId: net.unitId ?? undefined } : { modbusAddress: modbusAddress ?? undefined }),
  };
  // Only what was changed here is sent: somebody else may have changed the rest.
  const changed = Object.fromEntries(Object.entries(fields).filter(([key, value]) => device && value !== device[key as keyof typeof device]));
  const comesToRest = ["model", "host", "port", "unitId", "modbusAddress"].some((key) => key in changed);
  const valid = profile !== undefined && title !== "" && reachable && pollIntervalSec !== null;
  const saving = create.isPending || update.isPending;

  const save = () => {
    if (device) update.mutate({ id: device.id, ...changed });
    else create.mutate({ ...fields, ...(conn === "bus" ? { gatewayId: Number(gatewayId) } : {}) });
  };
  const runTest = () =>
    test.mutate({
      model,
      ...(conn === "tcp"
        ? { host: net.host, port: net.port!, unitId: net.unitId! }
        : { gatewayId: device?.gatewayId ?? Number(gatewayId), modbusAddress: modbusAddress! }),
    });

  return (
    <>
      <Dialog open onOpenChange={(open) => !open && onClose()}>
        <DialogContent className="max-h-[90vh] max-w-lg overflow-y-auto">
          <DialogHeader>
            <DialogTitle>{device ? `${t.common.edit}: ${device.name}` : d.addDevice}</DialogTitle>
            <DialogDescription>{conn === "tcp" ? d.tcpNote : d.busNote}</DialogDescription>
          </DialogHeader>
          <div className="min-w-0 space-y-4">
            {!device && !gateway && (
              <Tabs value={conn} onValueChange={(v) => setConn(v as "bus" | "tcp")}>
                <TabsList className="h-auto w-full flex-wrap">
                  <TabsTrigger value="bus" className="flex-1">{d.viaGateway}</TabsTrigger>
                  <TabsTrigger value="tcp" className="flex-1">{d.directTcp}</TabsTrigger>
                </TabsList>
              </Tabs>
            )}

            <div className="space-y-1.5">
              <Label htmlFor="device-model">{d.profile}</Label>
              <Select value={model} onValueChange={setModel}>
                <SelectTrigger id="device-model" className="w-full">
                  <SelectValue placeholder="Huawei / Sungrow / SMA / …" />
                </SelectTrigger>
                <SelectContent className="max-h-72">
                  {choices.map((p) => (
                    <SelectItem key={p.model} value={p.model}>
                      <span className="font-medium">{p.brand ?? ""}</span> {p.label}
                      <span className="ml-2 text-xs text-muted-foreground">
                        {p.name}
                        {p.own ? ` · ${(wholePlatform && p.orgName) || d.ownProfile}` : ""}
                      </span>
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>

            <div className="space-y-1.5">
              <Label htmlFor="device-name">{t.common.name}</Label>
              <Input id="device-name" value={name} maxLength={255} onChange={(e) => setName(e.target.value)} placeholder={device ? "" : title} />
            </div>

            {conn === "bus" ? (
              <div className="grid grid-cols-2 gap-3">
                {!device && !gateway && (
                  <div className="col-span-2 space-y-1.5">
                    <Label htmlFor="device-gateway">{t.meters.gateway}</Label>
                    <Select value={gatewayId} onValueChange={setGatewayId}>
                      <SelectTrigger id="device-gateway" className="w-full">
                        <SelectValue />
                      </SelectTrigger>
                      <SelectContent>
                        {(gateways.data ?? [])
                          .filter((g) => g.transport !== "tcp")
                          .map((g) => (
                            <SelectItem key={g.id} value={String(g.id)}>
                              {g.name}
                            </SelectItem>
                          ))}
                      </SelectContent>
                    </Select>
                  </div>
                )}
                <Whole id="device-address" label={t.meters.modbusAddress} value={address} onChange={setAddress} ok={modbusAddress !== null} range="1–247" />
                <Whole id="device-interval" label={d.pollInterval} value={interval} onChange={setInterval} ok={pollIntervalSec !== null} range={`${least}–3600`} />
              </div>
            ) : (
              <div className="grid grid-cols-2 gap-3">
                <div className="space-y-1.5">
                  <Label htmlFor="device-host">{d.host}</Label>
                  <Input id="device-host" value={host} onChange={(e) => setHost(e.target.value)} placeholder="192.168.1.50" />
                </div>
                <Whole id="device-port" label={d.port} value={port} onChange={setPort} ok={net.port !== null} range="1–65535" />
                <Whole id="device-unit" label={d.unitId} value={unitId} onChange={setUnitId} ok={net.unitId !== null} range="0–255" />
                <Whole id="device-interval" label={d.pollInterval} value={interval} onChange={setInterval} ok={pollIntervalSec !== null} range={`${least}–3600`} />
              </div>
            )}

            <div className="space-y-1.5">
              <Label htmlFor="device-site">{d.siteOptional}</Label>
              <Select value={siteId} onValueChange={setSiteId}>
                <SelectTrigger id="device-site" className="w-full">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value={NONE}>{conn === "bus" ? d.siteOfGateway : d.siteNone}</SelectItem>
                  {sitesThere.map((s) => (
                    <SelectItem key={s.id} value={String(s.id)}>
                      {s.name}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>

            {wholes.length > 0 && !hasParts && (
              <div className="space-y-1.5">
                <Label htmlFor="device-whole">{d.partOf}</Label>
                <Select value={partOfId} onValueChange={setPartOfId}>
                  <SelectTrigger id="device-whole" className="w-full">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent className="max-h-72">
                    <SelectItem value={NONE}>{d.partOfNone}</SelectItem>
                    {wholes.map((m) => (
                      <SelectItem key={m.id} value={String(m.id)}>
                        {m.name}
                        <span className="text-xs text-muted-foreground"> · {m.siteName ?? m.gatewayName}</span>
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
                <p className="text-xs text-muted-foreground">{d.partOfHint}</p>
              </div>
            )}

            <div className="space-y-2">
              <Button variant="outline" className="w-full" disabled={!profile || !reachable || test.isPending} onClick={runTest}>
                {test.isPending && <Loader2 className="mr-1 h-4 w-4 animate-spin" />}
                {d.testConnection}
              </Button>
              {!test.isPending && (test.data || test.error) && (
                <TestResult result={test.data ?? { asked: "device", ok: false, ms: 0, error: test.error!.message }} />
              )}
            </div>

            {device && comesToRest && <p className="text-xs text-amber-700 dark:text-amber-400">{d.restFirst}</p>}
          </div>
          <DialogFooter>
            <Button variant="outline" onClick={onClose}>
              {t.common.cancel}
            </Button>
            <Button disabled={!valid || saving || (device !== undefined && Object.keys(changed).length === 0)} onClick={save}>
              {saving && <Loader2 className="mr-1 h-4 w-4 animate-spin" />}
              {device ? t.common.save : t.common.add}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
      <ConfirmStillRunning
        change
        error={update.error}
        onClose={update.reset}
        onConfirm={() => update.variables && update.mutate({ ...update.variables, force: true })}
      />
    </>
  );
}

function Whole({ id, label, value, onChange, ok, range }: { id: string; label: string; value: string; onChange: (v: string) => void; ok: boolean; range: string }) {
  return (
    <div className="space-y-1.5">
      <Label htmlFor={id}>{label}</Label>
      <Input id={id} inputMode="numeric" value={value} aria-invalid={!ok} onChange={(e) => onChange(e.target.value)} />
      {!ok && <p className="text-xs text-red-600">{range}</p>}
    </div>
  );
}

type Result = Pick<Outputs["meters"]["testConnection"], "asked" | "ok" | "ms"> & { values?: Record<string, number>; error?: string };

function TestResult({ result: r }: { result: Result }) {
  const { t } = useI18n();
  const d = t.devices;
  const box = r.ok
    ? "border-emerald-200 bg-emerald-50 text-emerald-800 dark:border-emerald-900 dark:bg-emerald-950 dark:text-emerald-200"
    : "border-red-200 bg-red-50 text-red-800 dark:border-red-900 dark:bg-red-950 dark:text-red-200";
  if (r.asked === "gateway") return <div className={`rounded-md border p-2.5 text-xs ${box}`}>{r.ok ? d.testGatewayOk : d.testGatewayOffline}</div>;
  return (
    <div className={`rounded-md border p-2.5 text-xs ${box}`}>
      {r.ok ? (
        <>
          <span className="font-medium">{d.testOk}</span> ({r.ms} ms)
          <div className="mt-1 max-h-24 overflow-auto font-mono">
            {Object.entries(r.values ?? {})
              .slice(0, 12)
              .map(([k, v]) => `${k} = ${v}`)
              .join(" · ")}
          </div>
        </>
      ) : (
        <>
          <span className="font-medium">{d.testFailed}</span> — {inLanguageOfPage(r.error ?? "")}
        </>
      )}
    </div>
  );
}
