import { useState } from "react";
import { Link } from "react-router";
import { trpc, type Outputs } from "@/providers/trpc";
import { useAccess } from "@/hooks/use-access";
import { useI18n } from "@/i18n";
import { EmptyRow, StatusBadge, fmtTime } from "@/components/shared";
import { Card, CardContent } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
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
import { Pencil, Plus } from "lucide-react";
import { ConfirmButton, ConfirmStillRunning } from "@/components/ConfirmButton";
import { FormDialog } from "@/components/FormDialog";
import { isStillRunning } from "@/lib/errors";
import { useSortable } from "@/hooks/use-sortable";
import { SitesCard } from "@/components/SitesCard";
import { SortHeader } from "@/components/SortHeader";
import { toast } from "sonner";

type Gateway = Outputs["gateways"]["list"][number];
const NO_SITE = "none";

/** Adds a gateway, or changes one. Its UID and its model stay what they are. */
function GatewayDialog({ gateway, onClose }: { gateway?: Gateway; onClose: () => void }) {
  const { t } = useI18n();
  const g = t.gateways;
  const utils = trpc.useUtils();
  const sites = trpc.sites.list.useQuery();
  const [uid, setUid] = useState("");
  const [name, setName] = useState(gateway?.name ?? "");
  const [model, setModel] = useState<"G30" | "C30">("G30");
  const [siteId, setSiteId] = useState(gateway?.siteId ? String(gateway.siteId) : NO_SITE);
  // The devices that the platform reads itself have no topic.
  const [topicPrefix, setTopicPrefix] = useState(gateway && gateway.transport !== "tcp" ? gateway.topicPrefix : undefined);

  const done = {
    onSuccess: () => {
      utils.gateways.list.invalidate();
      toast.success(t.common.saved);
      onClose();
    },
    onError: (e: { message: string }) => toast.error(e.message),
  };
  const create = trpc.gateways.create.useMutation(done);
  const update = trpc.gateways.update.useMutation(done);
  const save = () => {
    const common = { name: name.trim(), siteId: siteId === NO_SITE ? null : Number(siteId) };
    if (gateway) update.mutate({ id: gateway.id, topicPrefix, ...common });
    else create.mutate({ uid: uid.trim(), model, ...common });
  };

  return (
    <FormDialog
      title={gateway ? `${t.common.edit}: ${gateway.name}` : g.addGateway}
      hint={gateway ? undefined : g.addHint}
      action={gateway ? t.common.save : t.common.add}
      ready={name.trim() !== "" && (gateway !== undefined || uid.trim() !== "")}
      pending={create.isPending || update.isPending}
      onClose={onClose}
      onConfirm={save}
    >
      {!gateway && (
        <div className="grid gap-4 sm:grid-cols-2">
          <div className="space-y-1.5">
            <Label htmlFor="gateway-uid">{g.uid}</Label>
            <Input id="gateway-uid" value={uid} onChange={(e) => setUid(e.target.value)} placeholder="867156067806820" className="font-mono" />
          </div>
          <div className="space-y-1.5">
            <Label htmlFor="gateway-model">{t.common.model}</Label>
            <Select value={model} onValueChange={(v) => setModel(v as "G30" | "C30")}>
              <SelectTrigger id="gateway-model" className="w-full">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="G30">G30 – JSON</SelectItem>
                <SelectItem value="C30">C30 – Modbus RTU</SelectItem>
              </SelectContent>
            </Select>
          </div>
        </div>
      )}
      <div className="space-y-1.5">
        <Label htmlFor="gateway-name">{t.common.name}</Label>
        <Input id="gateway-name" value={name} onChange={(e) => setName(e.target.value)} />
      </div>
      <div className="space-y-1.5">
        <Label htmlFor="gateway-site">{t.common.site}</Label>
        <Select value={siteId} onValueChange={setSiteId}>
          <SelectTrigger id="gateway-site" className="w-full">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value={NO_SITE}>{t.devices.siteNone}</SelectItem>
            {(sites.data ?? []).map((site) => (
              <SelectItem key={site.id} value={String(site.id)}>
                {site.name}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
      </div>
      {topicPrefix !== undefined && (
        <div className="space-y-1.5">
          <Label htmlFor="gateway-topic">{g.topicPrefix}</Label>
          <Input id="gateway-topic" className="font-mono" value={topicPrefix} onChange={(e) => setTopicPrefix(e.target.value)} />
          <p className="text-xs text-muted-foreground">{g.topicPrefixHint}</p>
        </div>
      )}
    </FormDialog>
  );
}

export default function Gateways() {
  const { t } = useI18n();
  const { canConfigure } = useAccess();
  const utils = trpc.useUtils();
  const gateways = trpc.gateways.list.useQuery(undefined, { refetchInterval: 5000 });
  const { sort, toggle, sorted } = useSortable();
  const rows = sorted(gateways.data ?? [], {
    status: (g) => g.status,
    name: (g) => g.name,
    model: (g) => g.model,
    uid: (g) => g.uid,
    site: (g) => g.siteName,
    meters: (g) => g.meterCount,
    lastSeen: (g) => (g.lastSeenAt ? new Date(g.lastSeenAt) : null),
  });
  const [open, setOpen] = useState<Gateway | "new" | null>(null);
  const remove = trpc.gateways.remove.useMutation({
    onSuccess: () => utils.gateways.list.invalidate(),
    onError: (e) => !isStillRunning(e) && toast.error(e.message),
  });

  return (
    <div className="space-y-6">
      <div className="flex items-center justify-between">
        <div>
          <h1 className="text-2xl font-bold tracking-tight">{t.gateways.title}</h1>
          <p className="text-sm text-muted-foreground">{t.gateways.subtitle}</p>
        </div>
        {canConfigure ? (
          <Button onClick={() => setOpen("new")} className="gap-2">
            <Plus className="h-4 w-4" /> {t.gateways.addGateway}
          </Button>
        ) : null}
      </div>

      <Card>
        <CardContent className="p-0">
          <Table>
            <TableHeader>
              <TableRow>
                <SortHeader column="status" sort={sort} onToggle={toggle}>{t.common.status}</SortHeader>
                <SortHeader column="name" sort={sort} onToggle={toggle}>{t.common.name}</SortHeader>
                <SortHeader column="model" sort={sort} onToggle={toggle}>{t.common.model}</SortHeader>
                <SortHeader column="uid" sort={sort} onToggle={toggle}>{t.gateways.uid}</SortHeader>
                <TableHead>{t.gateways.transport}</TableHead>
                <SortHeader column="site" sort={sort} onToggle={toggle}>{t.common.site}</SortHeader>
                <SortHeader column="meters" sort={sort} onToggle={toggle}>{t.gateways.meters}</SortHeader>
                <SortHeader column="lastSeen" sort={sort} onToggle={toggle}>{t.common.lastSeen}</SortHeader>
                {canConfigure ? <TableHead className="text-right">{t.common.actions}</TableHead> : null}
              </TableRow>
            </TableHeader>
            <TableBody>
              {rows.map((g) => (
                <TableRow key={g.id}>
                  <TableCell>
                    <StatusBadge status={g.status} />
                  </TableCell>
                  <TableCell>
                    <Link to={`/gateways/${g.id}`} className="font-medium text-emerald-700 hover:underline">
                      {g.name}
                    </Link>
                  </TableCell>
                  <TableCell>{g.model}</TableCell>
                  <TableCell className="font-mono text-xs">{g.uid}</TableCell>
                  <TableCell className="text-xs">
                    {g.transport === "transparent" ? t.gateways.transparent : g.transport === "tcp" ? t.devices.directTcp : t.gateways.json}
                  </TableCell>
                  <TableCell>{g.siteName ?? "—"}</TableCell>
                  <TableCell>{g.meterCount}</TableCell>
                  <TableCell className="text-xs">{g.transport === "tcp" ? "—" : g.lastSeenAt ? fmtTime(g.lastSeenAt) : t.common.never}</TableCell>
                  {canConfigure ? (
                    <TableCell className="space-x-1 text-right whitespace-nowrap">
                      <Button
                        variant="ghost"
                        size="icon"
                        aria-label={`${t.common.edit}: ${g.name}`}
                        onClick={() => setOpen(g)}
                      >
                        <Pencil className="h-4 w-4 text-muted-foreground" />
                      </Button>
                      <ConfirmButton
                        title={`${t.common.delete}: ${g.name}`}
                        disabled={remove.isPending}
                        pending={remove.isPending && remove.variables?.id === g.id}
                        description={t.gateways.deleteHint}
                        onConfirm={() => remove.mutate({ id: g.id })}
                      />
                    </TableCell>
                  ) : null}
                </TableRow>
              ))}
              {rows.length === 0 && (
                <EmptyRow columns={9} centred>{t.common.noData}. {t.gateways.addHint}</EmptyRow>
              )}
            </TableBody>
          </Table>
        </CardContent>
      </Card>

      <ConfirmStillRunning
        error={remove.error}
        onClose={remove.reset}
        onConfirm={() => remove.variables && remove.mutate({ ...remove.variables, force: true })}
      />

      {open && <GatewayDialog gateway={open === "new" ? undefined : open} onClose={() => setOpen(null)} />}

      <SitesCard />
    </div>
  );
}
