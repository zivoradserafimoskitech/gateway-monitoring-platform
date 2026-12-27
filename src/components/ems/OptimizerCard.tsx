// §9.3: which batteries the tariff planner runs, and what it would do.
//
// Two things on this screen are deliberate. The optimiser is OFF by default,
// because a planner that starts commanding a battery because somebody filled
// in a price table is not a planner anybody asked for. And the preview comes
// from the same function that writes the real plan, so what an operator
// approves is what will run.
import { useState } from "react";
import { trpc, type Outputs } from "@/providers/trpc";
import { useAccess } from "@/hooks/use-access";
import { useI18n } from "@/i18n";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Switch } from "@/components/ui/switch";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { fmt } from "@/components/shared";
import { BrainCircuit, Loader2 } from "lucide-react";
import { readNumber } from "@/lib/number";
import { toast } from "sonner";
import { PlanTable } from "./parts";

type BatteryRow = Outputs["ems"]["batteries"][number];

export function OptimizerCard() {
  const { t } = useI18n();
  const batteries = trpc.ems.batteries.useQuery();
  const [previewFor, setPreviewFor] = useState<number | null>(null);
  const rows = batteries.data ?? [];

  return (
    <Card>
      <CardHeader>
        <CardTitle className="flex items-center gap-2">
          <BrainCircuit className="h-4 w-4" /> {t.tariff.econTitle}
        </CardTitle>
        <CardDescription>{t.tariff.econHint}</CardDescription>
      </CardHeader>
      <CardContent className="space-y-4">
        {rows.length === 0 ? (
          <p className="text-sm text-muted-foreground">{t.soh.empty}</p>
        ) : (
          <Table>
            <TableHeader className="[&_th]:whitespace-normal">
              <TableRow>
                <TableHead>{t.soh.device}</TableHead>
                <TableHead>{t.tariff.maxPowerKw}</TableHead>
                <TableHead>{t.tariff.efficiency}</TableHead>
                <TableHead>{t.tariff.minSoc}</TableHead>
                <TableHead>{t.tariff.maxSoc}</TableHead>
                <TableHead title={t.tariff.cycleCostHint}>{t.tariff.cycleCost}</TableHead>
                <TableHead>{t.tariff.optimizerEnabled}</TableHead>
                <TableHead className="text-right">{t.common.actions}</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {rows.map((b) => (
                <SettingsRow
                  key={b.meterId}
                  battery={b}
                  previewOpen={previewFor === b.meterId}
                  onPreview={() => setPreviewFor((id) => (id === b.meterId ? null : b.meterId))}
                />
              ))}
            </TableBody>
          </Table>
        )}
        {previewFor !== null && <Preview meterId={previewFor} />}
      </CardContent>
    </Card>
  );
}

const text = (n: number | undefined): string => (n === undefined ? "" : String(n));

function SettingsRow({ battery, previewOpen, onPreview }: { battery: BatteryRow; previewOpen: boolean; onPreview: () => void }) {
  const { t } = useI18n();
  const { canConfigure } = useAccess();
  const utils = trpc.useUtils();
  const { economics, power } = battery;
  const [kw, setKw] = useState(text(economics?.maxPowerKw ?? (power ? Math.max(power.maxKw, -power.minKw) : undefined)));
  const [efficiency, setEfficiency] = useState(text(Math.round((economics?.roundTripEfficiency ?? 0.9) * 1000) / 10));
  const [minSoc, setMinSoc] = useState(text(economics?.minSocPct ?? 10));
  const [maxSoc, setMaxSoc] = useState(text(economics?.maxSocPct ?? 90));
  // Left empty for a new battery: free wear is a decision, not a default.
  const [cost, setCost] = useState(text(economics?.cycleCost));
  const [on, setOn] = useState(economics?.optimizerEnabled ?? false);

  const save = trpc.ems.economics.set.useMutation({
    onSuccess: ({ notPlanned }) => {
      void utils.ems.batteries.invalidate();
      void utils.ems.economics.preview.invalidate({ meterId: battery.meterId });
      void utils.ems.plans.invalidate({ meterId: battery.meterId });
      if (notPlanned) toast.warning(`${t.tariff.econSaved}. ${t.tariff.noPlan}: ${t.tariff.reasons[notPlanned]}`);
      else toast.success(t.tariff.econSaved);
    },
    onError: (e) => toast.error(e.message),
  });

  const cells = [kw, efficiency, minSoc, maxSoc, cost];
  const [kwN, efficiencyN, minN, maxN, costN] = cells.map(readNumber);
  const valid =
    cells.every((c) => Number.isFinite(readNumber(c))) &&
    kwN > 0 && efficiencyN >= 10 && efficiencyN <= 100 && minN >= 0 && maxN <= 100 && maxN > minN && costN >= 0;
  const missing = [
    ...(!power ? (["no_setpoint"] as const) : !battery.allowed ? (["not_verified"] as const) : []),
    ...(battery.health?.nameplateKwh == null ? (["no_nameplate"] as const) : []),
  ];

  const cell = (value: string, set: (v: string) => void, label: string, width = "w-16") => (
    <TableCell>
      <Input className={`h-8 ${width}`} inputMode="decimal" aria-label={label} value={value} disabled={!canConfigure} onChange={(e) => set(e.target.value)} />
    </TableCell>
  );

  return (
    <TableRow>
      <TableCell>
        <span className="font-medium">{battery.meterName}</span>
        {missing.map((m) => (
          <p key={m} className="max-w-56 whitespace-normal text-xs first-letter:uppercase text-amber-700 dark:text-amber-400">
            {t.tariff.reasons[m]}
          </p>
        ))}
      </TableCell>
      {cell(kw, setKw, t.tariff.maxPowerKw, "w-20")}
      {cell(efficiency, setEfficiency, t.tariff.efficiency)}
      {cell(minSoc, setMinSoc, t.tariff.minSoc)}
      {cell(maxSoc, setMaxSoc, t.tariff.maxSoc)}
      {cell(cost, setCost, t.tariff.cycleCost, "w-24")}
      <TableCell>
        <Switch checked={on} disabled={!canConfigure} onCheckedChange={setOn} aria-label={t.tariff.optimizerEnabled} />
      </TableCell>
      <TableCell className="space-x-1 whitespace-nowrap text-right">
        <Button size="sm" variant="outline" disabled={!economics} aria-expanded={previewOpen} onClick={onPreview}>
          {t.tariff.preview}
        </Button>
        {canConfigure && (
          <Button
            size="sm"
            disabled={!valid || save.isPending}
            onClick={() =>
              save.mutate({
                meterId: battery.meterId,
                maxPowerKw: kwN,
                roundTripEfficiency: efficiencyN / 100,
                minSocPct: minN,
                maxSocPct: maxN,
                cycleCost: costN,
                optimizerEnabled: on,
              })
            }
          >
            {save.isPending ? <Loader2 className="h-3 w-3 animate-spin" /> : t.common.save}
          </Button>
        )}
      </TableCell>
    </TableRow>
  );
}

function Preview({ meterId }: { meterId: number }) {
  const { t } = useI18n();
  const preview = trpc.ems.economics.preview.useQuery({ meterId });
  if (preview.isLoading) return <Loader2 className="h-4 w-4 animate-spin" />;
  if (!preview.data) return <p className="text-sm text-red-600">{preview.error?.message}</p>;
  const { plan, socPct, currency, skipped } = preview.data;
  const money = (n: number) => `${fmt(n)} ${currency ?? ""}`;
  return (
    <div className="space-y-2 rounded-md border border-border p-3">
      <h3 className="text-xs font-medium uppercase tracking-wide text-muted-foreground">{t.tariff.previewTitle}</h3>
      {skipped && (
        <p className="text-sm text-muted-foreground">
          {t.tariff.noPlan}: {t.tariff.reasons[skipped]}
        </p>
      )}
      {plan && plan.blocks.length > 0 && (
        <>
          <p className="text-sm">
            {socPct === null ? t.tariff.socUnknown : `${t.tariff.socNow} ${fmt(socPct, 0)} %`} · {t.tariff.grossMargin} {money(plan.grossMargin)} ·{" "}
            {t.tariff.wearCost} {money(plan.wearCost)} ·{" "}
            <span className="font-medium">
              {t.tariff.netMargin} {money(plan.netMargin)}
            </span>
          </p>
          <PlanTable rows={plan.blocks} now={preview.dataUpdatedAt} currency={currency} />
        </>
      )}
    </div>
  );
}
