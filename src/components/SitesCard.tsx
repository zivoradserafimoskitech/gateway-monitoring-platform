// The sites: where they are, in which time zone, and which meter measures what
// each takes from the grid.
import { useState } from "react";
import { Link } from "react-router";
import { Network, Pencil, Plus } from "lucide-react";
import { toast } from "sonner";
import { trpc, type Outputs } from "@/providers/trpc";
import { useAccess } from "@/hooks/use-access";
import { useI18n } from "@/i18n";
import { ConfirmButton } from "@/components/ConfirmButton";
import { FormDialog } from "@/components/FormDialog";
import { TimezoneInput } from "@/components/TimezoneInput";
import { EmptyRow } from "@/components/shared";
import { Button } from "@/components/ui/button";
import { Card, CardAction, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { browserTimezone } from "@/lib/time";
import { isTimeZone } from "@contracts/tz";

type Site = Outputs["sites"]["list"][number];
const NONE = "none";

function SiteDialog({ site, onClose }: { site?: Site; onClose: () => void }) {
  const { t } = useI18n();
  const s = t.settings;
  const utils = trpc.useUtils();
  const [name, setName] = useState(site?.name ?? "");
  const [address, setAddress] = useState(site?.address ?? "");
  const [timezone, setTimezone] = useState(site?.timezone ?? browserTimezone());
  const [gridMeterId, setGridMeterId] = useState(site?.gridMeterId ? String(site.gridMeterId) : NONE);
  const place = trpc.sites.devices.useQuery({ id: site?.id ?? 0 }, { enabled: site !== undefined });
  const meters = (place.data?.devices ?? []).filter((d) => d.deviceType === "meter" && d.partOfId === null);

  const saved = () => {
    void utils.invalidate();
    toast.success(t.common.saved);
    onClose();
  };
  const create = trpc.sites.create.useMutation({ onSuccess: saved });
  const update = trpc.sites.update.useMutation({ onSuccess: saved });
  const fields = { name: name.trim(), timezone };
  return (
    <FormDialog
      title={site ? `${s.editSite}: ${site.name}` : s.addSite}
      action={site ? t.common.save : t.common.add}
      ready={fields.name !== "" && isTimeZone(timezone)}
      pending={create.isPending || update.isPending}
      onClose={onClose}
      onConfirm={() =>
        site
          ? update.mutate({ id: site.id, ...fields, address: address.trim() || null, gridMeterId: gridMeterId === NONE ? null : Number(gridMeterId) })
          : create.mutate({ ...fields, address: address.trim() || undefined })
      }
    >
      <div className="space-y-1.5">
        <Label htmlFor="site-name">{t.common.name}</Label>
        <Input id="site-name" value={name} maxLength={255} onChange={(e) => setName(e.target.value)} />
      </div>
      <div className="space-y-1.5">
        <Label htmlFor="site-address">{t.common.address}</Label>
        <Input id="site-address" value={address} maxLength={500} onChange={(e) => setAddress(e.target.value)} />
      </div>
      <div className="space-y-1.5">
        <Label htmlFor="site-zone">{s.timezone}</Label>
        <TimezoneInput id="site-zone" value={timezone} onChange={setTimezone} />
        <p className="text-xs text-muted-foreground">{s.timezoneHint}</p>
      </div>
      {site && meters.length > 0 && (
        <div className="space-y-1.5">
          <Label htmlFor="site-grid">{s.gridMeter}</Label>
          <Select value={gridMeterId} onValueChange={setGridMeterId}>
            <SelectTrigger id="site-grid" className="w-full">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value={NONE}>{meters.length === 1 ? s.gridMeterOnly.replace("{name}", meters[0].name) : s.gridMeterNone}</SelectItem>
              {meters.map((m) => (
                <SelectItem key={m.id} value={String(m.id)}>
                  {m.name}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
          <p className="text-xs text-muted-foreground">{s.gridMeterHint}</p>
        </div>
      )}
    </FormDialog>
  );
}

export function SitesCard() {
  const { t } = useI18n();
  const s = t.settings;
  const { canConfigure } = useAccess();
  const utils = trpc.useUtils();
  const sites = trpc.sites.list.useQuery();
  const [open, setOpen] = useState<"new" | Site | null>(null);
  const remove = trpc.sites.remove.useMutation({
    onSuccess: (r) => {
      void utils.invalidate();
      // Its hardware is not deleted with it, only no longer at a site.
      toast.success(`${s.siteRemoved} (${r.unboundGateways + r.unboundMeters})`);
    },
  });
  return (
    <Card>
      <CardHeader>
        <CardTitle>{s.sites}</CardTitle>
        {canConfigure && (
          <CardAction>
            <Button size="sm" className="gap-1.5" onClick={() => setOpen("new")}>
              <Plus className="h-4 w-4" /> {s.addSite}
            </Button>
          </CardAction>
        )}
      </CardHeader>
      <CardContent>
        <Table>
          <TableHeader>
            <TableRow>
              <TableHead>{t.common.name}</TableHead>
              <TableHead>{t.common.address}</TableHead>
              <TableHead>{s.timezone}</TableHead>
              <TableHead />
            </TableRow>
          </TableHeader>
          <TableBody>
            {(sites.data ?? []).map((site) => (
              <TableRow key={site.id}>
                <TableCell className="font-medium">{site.name}</TableCell>
                <TableCell className="max-w-64 whitespace-normal">{site.address || "—"}</TableCell>
                <TableCell>{site.timezone}</TableCell>
                <TableCell className="text-right whitespace-nowrap">
                  <Button variant="ghost" size="sm" asChild>
                    <Link to={`/sites/${site.id}/diagram`} className="gap-1.5">
                      <Network className="h-4 w-4" /> {t.diagram.openDiagram}
                    </Link>
                  </Button>
                  {canConfigure && (
                    <>
                      <Button variant="ghost" size="sm" aria-label={`${t.common.edit}: ${site.name}`} onClick={() => setOpen(site)}>
                        <Pencil className="h-4 w-4 text-muted-foreground" />
                      </Button>
                      <ConfirmButton
                        title={`${s.removeSite}: ${site.name}`}
                        description={s.removeSiteHint}
                        pending={remove.isPending && remove.variables.id === site.id}
                        onConfirm={() => remove.mutate({ id: site.id })}
                      />
                    </>
                  )}
                </TableCell>
              </TableRow>
            ))}
            {sites.data?.length === 0 && <EmptyRow columns={4}>{t.common.noData}</EmptyRow>}
          </TableBody>
        </Table>
      </CardContent>
      {open && <SiteDialog site={open === "new" ? undefined : open} onClose={() => setOpen(null)} />}
    </Card>
  );
}
