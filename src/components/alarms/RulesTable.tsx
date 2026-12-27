import { useState } from "react";
import { Pencil, Plus } from "lucide-react";
import { lasting } from "@contracts/alarm-texts";
import { metricName, metricUnit } from "@contracts/metric-names";
import { trpc } from "@/providers/trpc";
import { useAccess } from "@/hooks/use-access";
import { useI18n } from "@/i18n";
import { inLanguageOfPage } from "@/i18n/server-messages";
import { ConfirmButton } from "@/components/ConfirmButton";
import { OwnerBadge } from "@/components/Owner";
import { fmt, SeverityBadge } from "@/components/shared";
import { Button } from "@/components/ui/button";
import { Card, CardContent } from "@/components/ui/card";
import { Switch } from "@/components/ui/switch";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { RuleDialog, type Rule } from "./RuleDialog";

export function RulesTable() {
  const { t } = useI18n();
  const a = t.alarms;
  const { canConfigure } = useAccess();
  const utils = trpc.useUtils();
  const rules = trpc.alarms.listRules.useQuery();
  const [open, setOpen] = useState<Rule | "new" | null>(null);

  const changed = { onSettled: () => void utils.alarms.invalidate() };
  const toggle = trpc.alarms.toggleRule.useMutation(changed);
  const remove = trpc.alarms.deleteRule.useMutation(changed);

  const time = (seconds: number) => inLanguageOfPage(lasting(seconds));
  return (
    <Card>
      <CardContent className="space-y-4">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <p className="max-w-3xl text-sm text-muted-foreground">{a.rulesHint}</p>
          {canConfigure ? (
            <Button onClick={() => setOpen("new")}>
              <Plus className="h-4 w-4" /> {a.addRule}
            </Button>
          ) : null}
        </div>
        <Table>
          <TableHeader>
            <TableRow>
              <TableHead>{t.common.name}</TableHead>
              <TableHead>{a.condition}</TableHead>
              <TableHead>{a.severity}</TableHead>
              <TableHead>{a.appliesTo}</TableHead>
              <TableHead>{t.common.enabled}</TableHead>
              {canConfigure ? <TableHead className="text-right">{t.common.actions}</TableHead> : null}
            </TableRow>
          </TableHeader>
          <TableBody>
            {(rules.data ?? []).map((r) => (
              <TableRow key={r.id} className={r.enabled ? undefined : "text-muted-foreground"}>
                <TableCell className="font-medium">
                  {inLanguageOfPage(r.name)}
                  <OwnerBadge of={r} />
                </TableCell>
                <TableCell className="text-sm">
                  {inLanguageOfPage(metricName(r.metric))}
                  {r.operator === "stuck" ? null : ` ${r.operator === "gt" ? ">" : "<"} ${fmt(r.threshold, 3)} ${metricUnit(r.metric)}`}
                  {r.operator === "stuck" || r.durationSec > 0 ? (
                    <span className="block text-xs text-muted-foreground">
                      {r.operator === "stuck" ? a.unchangedFor.replace("{time}", time(r.threshold)) : a.lastingFor.replace("{time}", time(r.durationSec))}
                    </span>
                  ) : null}
                </TableCell>
                <TableCell>
                  <SeverityBadge severity={r.severity} />
                </TableCell>
                <TableCell className="text-sm">{r.meterId === null ? a.allDevices : (r.meterName ?? "—")}</TableCell>
                <TableCell>
                  <Switch
                    checked={r.enabled}
                    disabled={!canConfigure || !r.mayChange || (toggle.isPending && toggle.variables.id === r.id)}
                    aria-label={`${t.common.enabled}: ${r.name}`}
                    onCheckedChange={(enabled) => toggle.mutate({ id: r.id, enabled })}
                  />
                </TableCell>
                {canConfigure ? (
                  <TableCell className="text-right whitespace-nowrap">
                    {r.mayChange ? (
                      <>
                        <Button variant="ghost" size="sm" aria-label={`${t.common.edit}: ${r.name}`} onClick={() => setOpen(r)}>
                          <Pencil className="h-4 w-4" />
                        </Button>
                        <ConfirmButton title={`${t.common.delete}: ${r.name}`} description={a.deleteRuleHint} onConfirm={() => remove.mutate({ id: r.id })} />
                      </>
                    ) : null}
                  </TableCell>
                ) : null}
              </TableRow>
            ))}
            {rules.data?.length === 0 ? (
              <TableRow>
                <TableCell colSpan={6} className="py-10 text-center text-sm text-muted-foreground">
                  {a.noRules}
                </TableCell>
              </TableRow>
            ) : null}
          </TableBody>
        </Table>
        {open ? <RuleDialog rule={open === "new" ? undefined : open} onClose={() => setOpen(null)} /> : null}
      </CardContent>
    </Card>
  );
}
