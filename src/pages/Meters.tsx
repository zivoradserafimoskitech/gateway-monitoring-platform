import { useMemo, useState } from "react";
import { Link } from "react-router";
import { trpc } from "@/providers/trpc";
import { useSortable } from "@/hooks/use-sortable";
import { SortHeader } from "@/components/SortHeader";
import { useAccess } from "@/hooks/use-access";
import { useI18n } from "@/i18n";
import { StatusBadge, DeviceTypeBadge, fmtTime } from "@/components/shared";
import { DeviceDialog } from "@/components/DeviceDialog";
import { Card, CardContent } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Tabs, TabsList, TabsTrigger } from "@/components/ui/tabs";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import { Plus } from "lucide-react";
import { modelName } from "@contracts/profiles";

const TYPE_FILTERS = ["all", "meter", "inverter", "bess", "weather"] as const;

export default function Meters() {
  const { t } = useI18n();
  const { canConfigure } = useAccess();
  const [typeFilter, setTypeFilter] = useState<(typeof TYPE_FILTERS)[number]>("all");
  const [adding, setAdding] = useState(false);
  const meters = trpc.meters.list.useQuery(undefined, { refetchInterval: 5000 });

  const filtered = useMemo(() => {
    const all = meters.data ?? [];
    return typeFilter === "all" ? all : all.filter((m) => (m.deviceType ?? "meter") === typeFilter);
  }, [meters.data, typeFilter]);

  // §8: click-to-sort on top of the existing type filter.
  const { sort, toggle, sorted } = useSortable();
  const rows = sorted(filtered, {
    status: (m) => m.status,
    name: (m) => m.name,
    type: (m) => m.deviceType ?? "meter",
    brand: (m) => m.brand,
    model: (m) => modelName(m.model),
    site: (m) => m.siteName,
    lastSeen: (m) => (m.lastSeenAt ? new Date(m.lastSeenAt) : null),
  });

  const typeLabel = (ty: string) =>
    ty === "all"
      ? t.devices.allTypes
      : (t.devices as Record<string, string>)[ty] ?? ty;

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h1 className="text-2xl font-bold tracking-tight">{t.meters.title}</h1>
          <p className="text-sm text-muted-foreground">{t.meters.subtitle}</p>
        </div>
        {canConfigure ? (
          <Button className="gap-2" onClick={() => setAdding(true)}>
            <Plus className="h-4 w-4" /> {t.devices.addDevice}
          </Button>
        ) : null}
      </div>

      <Tabs value={typeFilter} onValueChange={(v) => setTypeFilter(v as typeof typeFilter)}>
        <TabsList className="h-auto flex-wrap">
          {TYPE_FILTERS.map((ty) => (
            <TabsTrigger key={ty} value={ty}>
              {typeLabel(ty)}
            </TabsTrigger>
          ))}
        </TabsList>
      </Tabs>

      <Card>
        <CardContent className="p-0">
          <Table>
            <TableHeader>
              <TableRow>
                <SortHeader column="status" sort={sort} onToggle={toggle}>{t.common.status}</SortHeader>
                <SortHeader column="name" sort={sort} onToggle={toggle}>{t.common.name}</SortHeader>
                <SortHeader column="type" sort={sort} onToggle={toggle}>{t.devices.type}</SortHeader>
                <SortHeader column="brand" sort={sort} onToggle={toggle}>{t.devices.brand}</SortHeader>
                <SortHeader column="model" sort={sort} onToggle={toggle}>{t.common.model}</SortHeader>
                <TableHead>{t.devices.connection}</TableHead>
                <SortHeader column="site" sort={sort} onToggle={toggle}>{t.common.site}</SortHeader>
                <SortHeader column="lastSeen" sort={sort} onToggle={toggle}>{t.common.lastSeen}</SortHeader>
              </TableRow>
            </TableHeader>
            <TableBody>
              {rows.map((m) => (
                <TableRow key={m.id}>
                  <TableCell>
                    <StatusBadge status={m.status} />
                  </TableCell>
                  <TableCell>
                    <Link to={`/meters/${m.id}`} className="font-medium text-emerald-700 hover:underline">
                      {m.name}
                    </Link>
                  </TableCell>
                  <TableCell>
                    <DeviceTypeBadge type={m.deviceType ?? "meter"} />
                  </TableCell>
                  <TableCell>{m.brand ?? "—"}</TableCell>
                  <TableCell className="text-xs">{modelName(m.model)}</TableCell>
                  <TableCell className="text-xs">
                    {m.host ? (
                      <span className="font-mono">
                        {m.host}:{m.port ?? 502} · unit {m.unitId ?? 1}
                      </span>
                    ) : (
                      <>
                        <Link to={`/gateways/${m.gatewayId}`} className="text-emerald-700 hover:underline">
                          {m.gatewayName}
                        </Link>
                        <span className="ml-1 font-mono text-muted-foreground">#{m.modbusAddress}</span>
                      </>
                    )}
                  </TableCell>
                  <TableCell>{m.siteName ?? "—"}</TableCell>
                  <TableCell className="text-xs">{m.lastSeenAt ? fmtTime(m.lastSeenAt) : t.common.never}</TableCell>
                </TableRow>
              ))}
              {rows.length === 0 && (
                <TableRow>
                  <TableCell colSpan={8} className="py-10 text-center text-sm text-muted-foreground">
                    {t.common.noData}
                  </TableCell>
                </TableRow>
              )}
            </TableBody>
          </Table>
        </CardContent>
      </Card>

      {adding && <DeviceDialog onClose={() => setAdding(false)} />}
    </div>
  );
}
