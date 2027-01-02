// One row for each device profile. A click opens it, one at a time: what can be
// done with it, and what it reads. Profiles of the shared library are changed
// by platform administrators only: everybody else makes a copy of their own.
import { useMemo, useState } from "react";
import { trpc, type Outputs } from "@/providers/trpc";
import { useAccess } from "@/hooks/use-access";
import { downloadFile } from "@/lib/download";
import { useI18n } from "@/i18n";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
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
import { Card, CardContent } from "@/components/ui/card";
import { ChevronDown, ChevronRight, Copy, Download, Search, Trash2 } from "lucide-react";
import { toast } from "sonner";
import { DeviceTypeBadge, EmptyRow } from "@/components/shared";
import { ConfirmButton } from "@/components/ConfirmButton";
import { CopyProfileDialog } from "./CopyProfileDialog";
import { ProfileVerifyWizard } from "./ProfileVerifyWizard";
import { RegisterMapEditor } from "./RegisterMapEditor";
import { cn } from "@/lib/utils";
import { DEVICE_TYPES } from "@contracts/devices";
import { PROFILE_SOURCES, type ProfileSource } from "@contracts/modbus";
import { quantitiesOf } from "@contracts/profiles";

// Wave 5 / T3: shape of the writable whitelist JSON (mirrors ControllableMap
// in api/control/execute.ts — kept local to avoid importing server code).
type ProfileControllable = Record<
  string,
  { address: number; fc?: 6 | 16; min: number; max: number; scale?: number; unit?: string; description?: string }
>;

export type ProfileRowData = Outputs["profiles"]["list"][number];
type VerificationStatus = ProfileRowData["verificationStatus"];

// Wave 5 / T1: verification status badge — draft profiles block control
// writes. Shared with any other profile surface (exported per wave-8 spec).
export function VerificationBadge({ status }: { status: VerificationStatus }) {
  const { t } = useI18n();
  const styles =
    status === "field_verified"
      ? "bg-emerald-100 text-emerald-700"
      : status === "bench_verified"
        ? "bg-sky-100 text-sky-700"
        : "bg-amber-100 text-amber-700";
  const label =
    status === "field_verified"
      ? t.settings.verificationField
      : status === "bench_verified"
        ? t.settings.verificationBench
        : t.settings.verificationUnverified;
  return <span className={"rounded-full px-2 py-0.5 text-[10px] font-medium " + styles}>{label}</span>;
}

function controllableCount(c: unknown): number {
  if (!c || typeof c !== "object") return 0;
  return Object.keys(c as ProfileControllable).length;
}

export function ProfilesTable({ profiles }: { profiles: ProfileRowData[] }) {
  const { t } = useI18n();
  const [search, setSearch] = useState("");
  const [typeFilter, setTypeFilter] = useState("all");
  const [verificationFilter, setVerificationFilter] = useState("all");
  const [sourceFilter, setSourceFilter] = useState("all");
  const [ownerFilter, setOwnerFilter] = useState("all");
  // Accordion single mode — at most one register-map editor mounted at a time.
  const [expandedId, setExpandedId] = useState<number | null>(null);

  const summary = useMemo(() => {
    let pv = 0;
    let bess = 0;
    let other = 0;
    let verified = 0;
    let withControl = 0;
    for (const p of profiles) {
      if (p.deviceType === "inverter") pv += 1;
      else if (p.deviceType === "bess") bess += 1;
      else other += 1;
      if (p.verificationStatus !== "draft") verified += 1;
      if (controllableCount(p.controllable) > 0) withControl += 1;
    }
    return { total: profiles.length, pv, bess, other, verified, withControl };
  }, [profiles]);

  const filtered = useMemo(() => {
    const q = search.trim().toLowerCase();
    return profiles.filter((p) => {
      if (typeFilter !== "all" && p.deviceType !== typeFilter) return false;
      if (verificationFilter !== "all" && p.verificationStatus !== verificationFilter) return false;
      if (sourceFilter !== "all" && p.source !== sourceFilter) return false;
      if (ownerFilter !== "all" && p.own !== (ownerFilter === "own")) return false;
      if (q) {
        const hay = `${p.name} ${p.brand ?? ""} ${p.label} ${p.orgName ?? ""}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });
  }, [profiles, search, typeFilter, verificationFilter, sourceFilter, ownerFilter]);

  const deviceTypeLabels: Record<string, string> = {
    meter: t.devices.meter,
    inverter: t.devices.inverter,
    bess: t.devices.bess,
    weather: t.devices.weather,
  };

  const showingOf = t.settings.showingOf
    .replace("{x}", String(filtered.length))
    .replace("{y}", String(profiles.length));

  const chip = "rounded-full bg-muted px-2.5 py-0.5 text-xs font-medium text-muted-foreground";

  return (
    <div className="space-y-3">
      {/* Summary chips — fleet overview at a glance */}
      <div className="flex flex-wrap items-center gap-2">
        <span className={chip}>
          {t.settings.summaryTotal}: {summary.total}
        </span>
        <span className={chip}>
          {t.settings.summaryPv}: {summary.pv}
        </span>
        <span className={chip}>
          {t.settings.summaryBess}: {summary.bess}
        </span>
        <span className={chip}>
          {t.settings.summaryOther}: {summary.other}
        </span>
        <span className="rounded-full bg-emerald-100 px-2.5 py-0.5 text-xs font-medium text-emerald-700">
          {t.settings.summaryVerified}: {summary.verified}
        </span>
        <span className="rounded-full bg-violet-100 px-2.5 py-0.5 text-xs font-medium text-violet-700">
          {t.settings.summaryWithControl}: {summary.withControl}
        </span>
      </div>

      {/* Search + filters (client-side) */}
      <div className="flex flex-wrap items-center gap-2">
        <div className="relative min-w-56 flex-1">
          <Search className="pointer-events-none absolute left-2.5 top-2.5 h-4 w-4 text-muted-foreground" />
          <Input
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            placeholder={t.settings.searchPlaceholder}
            className="pl-8"
            aria-label={t.settings.searchPlaceholder}
          />
        </div>
        <Select value={typeFilter} onValueChange={setTypeFilter}>
          <SelectTrigger className="w-40" aria-label={t.settings.filterType}>
            <SelectValue placeholder={t.settings.filterType} />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value="all">{t.settings.allTypes}</SelectItem>
            {DEVICE_TYPES.map((dt) => (
              <SelectItem key={dt} value={dt}>
                {deviceTypeLabels[dt] ?? dt}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
        <Select value={verificationFilter} onValueChange={setVerificationFilter}>
          <SelectTrigger className="w-44" aria-label={t.settings.filterVerification}>
            <SelectValue placeholder={t.settings.filterVerification} />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value="all">{t.settings.allVerification}</SelectItem>
            <SelectItem value="draft">{t.settings.verificationUnverified}</SelectItem>
            <SelectItem value="bench_verified">{t.settings.verificationBench}</SelectItem>
            <SelectItem value="field_verified">{t.settings.verificationField}</SelectItem>
          </SelectContent>
        </Select>
        <Select value={sourceFilter} onValueChange={setSourceFilter}>
          <SelectTrigger className="w-40" aria-label={t.settings.filterSource}>
            <SelectValue placeholder={t.settings.filterSource} />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value="all">{t.settings.allSources}</SelectItem>
            {PROFILE_SOURCES.map((source) => (
              <SelectItem key={source} value={source}>
                {t.settings.sources[source]}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
        <Select value={ownerFilter} onValueChange={setOwnerFilter}>
          <SelectTrigger className="w-44" aria-label={t.settings.filterOwner}>
            <SelectValue placeholder={t.settings.filterOwner} />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value="all">{t.settings.allOwners}</SelectItem>
            <SelectItem value="shared">{t.settings.sharedLibrary}</SelectItem>
            <SelectItem value="own">{t.settings.ownProfiles}</SelectItem>
          </SelectContent>
        </Select>
        <span className="text-xs text-muted-foreground">{showingOf}</span>
      </div>

      <Card>
        <CardContent className="p-0">
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>{t.settings.colModel}</TableHead>
                <TableHead>{t.settings.type}</TableHead>
                <TableHead>{t.settings.colSource}</TableHead>
                <TableHead>{t.settings.colVerification}</TableHead>
                <TableHead className="w-20 text-right">{t.settings.colRegisters}</TableHead>
                <TableHead className="w-20 text-right">{t.settings.colControl}</TableHead>
                <TableHead className="w-20 text-right">{t.settings.colDevices}</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {filtered.map((p) => (
                <ProfileTableRow
                  key={p.id}
                  profile={p}
                  expanded={expandedId === p.id}
                  onToggle={() => setExpandedId((cur) => (cur === p.id ? null : p.id))}
                  onCopied={setExpandedId}
                />
              ))}
              {filtered.length === 0 && (
                <EmptyRow columns={7} centred>{t.settings.noProfilesMatch}</EmptyRow>
              )}
            </TableBody>
          </Table>
        </CardContent>
      </Card>
    </div>
  );
}

function ProfileTableRow({
  profile: p,
  expanded,
  onToggle,
  onCopied,
}: {
  profile: ProfileRowData;
  expanded: boolean;
  onToggle: () => void;
  onCopied: (id: number) => void;
}) {
  const { t } = useI18n();
  const controllable = (p.controllable ?? null) as ProfileControllable | null;
  const ctrlCount = controllableCount(p.controllable);

  // Wave 5 / T2: export the profile back to the canonical CSV (share between
  // installations, diff after a vendor firmware revision).
  const exportCsv = trpc.profiles.exportCsv.useMutation({
    onSuccess: (res) => {
      downloadFile(res.filename, res.csv, "text/csv;charset=utf-8");
      toast.success(t.settings.csvExported);
    },
    onError: (e) => toast.error(e.message),
  });

  const { canConfigure, wholePlatform } = useAccess();
  const mayChange = canConfigure && p.mayChange;
  const [copying, setCopying] = useState(false);
  const utils = trpc.useUtils();
  const removeProfile = trpc.profiles.remove.useMutation({
    onSuccess: () => {
      void utils.profiles.list.invalidate();
      toast.success(t.settings.profileRemoved);
    },
    onError: (e) => toast.error(e.message),
  });

  return (
    <>
      {/* The button says what the row does, also to who does not use a mouse. */}
      <TableRow className={cn("cursor-pointer", expanded && "bg-muted/40")} onClick={onToggle}>
        <TableCell className="min-w-64 whitespace-normal">
          <button type="button" aria-expanded={expanded} title={expanded ? t.settings.hideMap : t.settings.showMap} className="flex items-start gap-2 text-left">
            {expanded ? <ChevronDown className="mt-0.5 h-4 w-4 shrink-0" /> : <ChevronRight className="mt-0.5 h-4 w-4 shrink-0" />}
            <span>
              <span className="block text-sm font-medium">
                {p.brand ? `${p.brand} ` : ""}
                {p.name}
                {p.own && (
                  <span className="ml-1.5 whitespace-nowrap rounded-full bg-indigo-100 px-2 py-0.5 text-[10px] font-medium text-indigo-700 dark:bg-indigo-950 dark:text-indigo-300">
                    {(wholePlatform && p.orgName) || t.devices.ownProfile}
                  </span>
                )}
              </span>
              <span className="block text-xs text-muted-foreground">{p.label}</span>
              {p.library?.outdated && <span className="block text-xs font-medium text-amber-700 dark:text-amber-400">{t.settings.libraryBadge}</span>}
            </span>
          </button>
        </TableCell>
        <TableCell>
          <DeviceTypeBadge type={p.deviceType} />
        </TableCell>
        <TableCell className="text-xs text-muted-foreground">
          {t.settings.sources[p.source as ProfileSource] ?? p.source} · <span className="uppercase">{p.protocol}</span>
        </TableCell>
        <TableCell>
          <div className="flex flex-wrap items-center gap-1">
            <VerificationBadge status={p.verificationStatus} />
            {p.allowUnverifiedControl && (
              <span
                className="rounded-full bg-amber-100 px-2 py-0.5 text-[10px] font-semibold uppercase text-amber-800"
                title={t.settings.commissioningOverride}
              >
                ⚠
              </span>
            )}
          </div>
        </TableCell>
        <TableCell className="text-right font-mono text-sm">{p.registerMap.length}</TableCell>
        <TableCell className="text-right font-mono text-sm">
          {ctrlCount > 0 ? ctrlCount : t.settings.controlNone}
        </TableCell>
        <TableCell className="text-right font-mono text-sm">{p.devices || "—"}</TableCell>
      </TableRow>
      {expanded && (
        <TableRow className="hover:bg-transparent">
          <TableCell colSpan={7} className="space-y-4 whitespace-normal bg-muted/40 p-4">
            <div className="flex flex-wrap gap-2">
              {mayChange && (
                <ProfileVerifyWizard
                  id={p.id}
                  model={p.model}
                  name={p.name}
                  label={p.label}
                  verificationStatus={p.verificationStatus}
                  allowUnverifiedControl={p.allowUnverifiedControl}
                  dischargePositive={p.dischargePositive}
                  controllable={controllable}
                  needsSign={p.needsSignTest}
                  readsBatteryPower={quantitiesOf(p).some((q) => q.key === "batteryPowerKw")}
                />
              )}
              {canConfigure && (
                <Button variant="outline" size="sm" className="gap-2" onClick={() => setCopying(true)}>
                  <Copy className="h-4 w-4" /> {t.settings.copyProfile}
                </Button>
              )}
              <Button variant="outline" size="sm" className="gap-2" disabled={exportCsv.isPending} onClick={() => exportCsv.mutate({ id: p.id })}>
                <Download className="h-4 w-4" /> {t.settings.csvExport}
              </Button>
              {mayChange && p.devices === 0 && (
                <ConfirmButton title={`${t.settings.removeProfile}: ${p.name}`} description={t.settings.removeProfileHint} onConfirm={() => removeProfile.mutate({ id: p.id })}>
                  <Button variant="outline" size="sm" className="gap-2" disabled={removeProfile.isPending}>
                    <Trash2 className="h-4 w-4 text-red-600" /> {t.settings.removeProfile}
                  </Button>
                </ConfirmButton>
              )}
            </div>
            <RegisterMapEditor profile={p} onCopy={() => setCopying(true)} />
          </TableCell>
        </TableRow>
      )}
      {copying && <CopyProfileDialog profile={p} onClose={() => setCopying(false)} onCopied={onCopied} />}
    </>
  );
}
