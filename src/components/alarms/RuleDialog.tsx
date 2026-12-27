// Making a rule and changing one. What it measures and where stays as it was
// made: about something else it would be another rule.
import { useState } from "react";
import { toast } from "sonner";
import { METRIC_NAMES, metricUnit } from "@contracts/metric-names";
import type { RegisterDef } from "@contracts/modbus";
import { trpc, type Outputs } from "@/providers/trpc";
import { useOwner } from "@/hooks/use-owner";
import { useI18n } from "@/i18n";
import { inLanguageOfPage } from "@/i18n/server-messages";
import { readNumber, readWhole } from "@/lib/number";
import { FormDialog } from "@/components/FormDialog";
import { OwnerField } from "@/components/Owner";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";

export type Rule = Outputs["alarms"]["listRules"][number];
const ALL = "all";
const SEVERITIES = ["info", "warning", "critical"] as const;

/** What can be measured: by this device, or by any. */
function useMeasurements(model: string | undefined) {
  const profiles = trpc.profiles.list.useQuery();
  const found = new Map<string, { label: string; unit: string }>();
  for (const p of profiles.data ?? []) {
    if (model !== undefined && p.model !== model) continue;
    for (const r of p.registerMap as RegisterDef[]) {
      if (found.has(r.key)) continue;
      found.set(r.key, { label: inLanguageOfPage(METRIC_NAMES[r.key] ?? r.label ?? r.key), unit: metricUnit(r.key) || (r.unit ?? "") });
    }
  }
  return [...found].map(([key, m]) => ({ key, ...m })).sort((a, b) => a.label.localeCompare(b.label));
}

export function RuleDialog({ rule, onClose }: { rule?: Rule; onClose: () => void }) {
  const { t } = useI18n();
  const a = t.alarms;
  const utils = trpc.useUtils();
  const devices = trpc.meters.list.useQuery();
  const owner = useOwner({ everybody: true });

  const [name, setName] = useState(rule?.name ?? "");
  const [device, setDevice] = useState(rule?.meterId ? String(rule.meterId) : ALL);
  const [metric, setMetric] = useState(rule?.metric ?? "");
  const [operator, setOperator] = useState<Rule["operator"]>(rule?.operator ?? "gt");
  const [limit, setLimit] = useState(rule && rule.operator !== "stuck" ? String(rule.threshold) : "");
  const [minutes, setMinutes] = useState(rule?.operator === "stuck" ? String(rule.threshold / 60) : "10");
  const [duration, setDuration] = useState(String(rule?.durationSec ?? 60));
  const [severity, setSeverity] = useState<Rule["severity"]>(rule?.severity ?? "warning");

  const measurements = useMeasurements(device === ALL ? undefined : devices.data?.find((d) => String(d.id) === device)?.model);
  const unit = measurements.find((m) => m.key === metric)?.unit;
  const stuck = operator === "stuck";
  const threshold = stuck ? Math.round(readNumber(minutes) * 60) : readNumber(limit);
  const thresholdOk = stuck ? threshold >= 60 && threshold <= 7 * 86_400 : Number.isFinite(threshold);
  const durationSec = stuck ? 0 : readWhole(duration, 0, 86_400);

  const saved = {
    onSuccess: () => {
      void utils.alarms.invalidate();
      toast.success(t.common.saved);
      onClose();
    },
  };
  const create = trpc.alarms.createRule.useMutation(saved);
  const update = trpc.alarms.updateRule.useMutation(saved);
  const valid = name.trim() !== "" && metric !== "" && thresholdOk && durationSec !== null && (rule !== undefined || device !== ALL || owner.known);

  const save = () => {
    const fields = { name: name.trim(), operator, threshold, severity, durationSec: durationSec! };
    if (rule) update.mutate({ id: rule.id, ...fields });
    else create.mutate({ ...fields, metric, ...(device === ALL ? { orgId: owner.owner } : { meterId: Number(device) }) });
  };

  return (
    <FormDialog
      title={rule ? `${t.common.edit}: ${rule.name}` : a.addRule}
      action={rule ? t.common.save : t.common.add}
      ready={valid}
      pending={create.isPending || update.isPending}
      onClose={onClose}
      onConfirm={save}
    >
      <div className="space-y-1.5">
        <Label htmlFor="rule-name">{t.common.name}</Label>
        <Input id="rule-name" value={name} maxLength={255} onChange={(e) => setName(e.target.value)} />
      </div>
      {rule ? null : (
        <>
          <div className="space-y-1.5">
            <Label htmlFor="rule-device">{a.appliesTo}</Label>
            <Select
              value={device}
              onValueChange={(v) => {
                setDevice(v);
                setMetric("");
              }}
            >
              <SelectTrigger id="rule-device" className="w-full">
                <SelectValue />
              </SelectTrigger>
              <SelectContent className="max-h-72">
                <SelectItem value={ALL}>{a.allDevices}</SelectItem>
                {(devices.data ?? []).map((d) => (
                  <SelectItem key={d.id} value={String(d.id)}>
                    {d.name}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>
          {device === ALL ? <OwnerField id="rule-owner" choice={owner} /> : null}
          <div className="space-y-1.5">
            <Label htmlFor="rule-metric">{a.measurement}</Label>
            <Select value={metric} onValueChange={setMetric}>
              <SelectTrigger id="rule-metric" className="w-full">
                <SelectValue />
              </SelectTrigger>
              <SelectContent className="max-h-72">
                {measurements.map((m) => (
                  <SelectItem key={m.key} value={m.key}>
                    {m.label}
                    {m.unit ? <span className="ml-2 text-xs text-muted-foreground">{m.unit}</span> : null}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>
        </>
      )}
      <div className="grid grid-cols-2 gap-3">
        <div className="space-y-1.5">
          <Label htmlFor="rule-operator">{a.condition}</Label>
          <Select value={operator} onValueChange={(v) => setOperator(v as Rule["operator"])}>
            <SelectTrigger id="rule-operator" className="w-full">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="gt">{a.above}</SelectItem>
              <SelectItem value="lt">{a.below}</SelectItem>
              <SelectItem value="stuck">{a.stuck}</SelectItem>
            </SelectContent>
          </Select>
        </div>
        {stuck ? (
          <div className="space-y-1.5">
            <Label htmlFor="rule-minutes">{a.stuckMinutes}</Label>
            <Input id="rule-minutes" inputMode="decimal" value={minutes} aria-invalid={!thresholdOk} onChange={(e) => setMinutes(e.target.value)} />
          </div>
        ) : (
          <div className="space-y-1.5">
            <Label htmlFor="rule-limit">
              {a.limit}
              {unit ? ` (${unit})` : ""}
            </Label>
            <Input id="rule-limit" inputMode="decimal" value={limit} aria-invalid={limit !== "" && !thresholdOk} onChange={(e) => setLimit(e.target.value)} />
          </div>
        )}
        {stuck ? null : (
          <div className="space-y-1.5">
            <Label htmlFor="rule-duration">{a.duration}</Label>
            <Input id="rule-duration" inputMode="numeric" value={duration} aria-invalid={durationSec === null} onChange={(e) => setDuration(e.target.value)} />
          </div>
        )}
        <div className="space-y-1.5">
          <Label htmlFor="rule-severity">{a.severity}</Label>
          <Select value={severity} onValueChange={(v) => setSeverity(v as Rule["severity"])}>
            <SelectTrigger id="rule-severity" className="w-full">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {SEVERITIES.map((s) => (
                <SelectItem key={s} value={s}>
                  {a[s]}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </div>
      </div>
      <p className="text-xs text-muted-foreground">{stuck ? a.stuckHint : a.durationHint}</p>
    </FormDialog>
  );
}
