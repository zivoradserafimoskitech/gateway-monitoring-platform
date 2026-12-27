// One rule, one device or one site that nobody is to be called about for a
// while. Unlike with planned work the alarm is raised and stays on record, and
// a reason has to be given: without one an installation ends up quiet for good.
import { useState } from "react";
import { Plus } from "lucide-react";
import { toast } from "sonner";
import { trpc } from "@/providers/trpc";
import { useAccess } from "@/hooks/use-access";
import { useNow } from "@/hooks/use-now";
import { usePeriod } from "@/hooks/use-period";
import { useI18n } from "@/i18n";
import { inLanguageOfPage } from "@/i18n/server-messages";
import { FormDialog } from "@/components/FormDialog";
import { OwnerBadge } from "@/components/Owner";
import { fmtTime } from "@/components/shared";
import { Button } from "@/components/ui/button";
import { Card, CardAction, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { EndButton, PeriodBadge, PeriodFields } from "./parts";

const SCOPES = ["meter", "rule", "site"] as const;
type Scope = (typeof SCOPES)[number];

function SilenceDialog({ onClose }: { onClose: () => void }) {
  const { t } = useI18n();
  const n = t.notif;
  const utils = trpc.useUtils();
  const lists = {
    rule: trpc.alarms.listRules.useQuery(),
    meter: trpc.meters.list.useQuery(),
    site: trpc.sites.list.useQuery(),
  };
  const [scope, setScope] = useState<Scope>("meter");
  const [refId, setRefId] = useState("");
  const period = usePeriod();
  const [reason, setReason] = useState("");
  const create = trpc.notifications.createSuppression.useMutation({
    onSuccess: () => {
      void utils.notifications.suppressions.invalidate();
      toast.success(t.common.saved);
      onClose();
    },
  });
  const choices: Array<{ id: number; name: string }> = lists[scope].data ?? [];
  return (
    <FormDialog
      title={n.addSilence}
      hint={n.silencesHint}
      action={t.common.add}
      ready={refId !== "" && period.ok && reason.trim() !== ""}
      pending={create.isPending}
      onClose={onClose}
      onConfirm={() => create.mutate({ scope, refId: Number(refId), startsAt: period.startsAt!, endsAt: period.endsAt!, reason: reason.trim() })}
    >
      <div className="grid gap-3 sm:grid-cols-2">
        <div className="space-y-1.5">
          <Label htmlFor="silence-scope">{n.silenceWhat}</Label>
          <Select
            value={scope}
            onValueChange={(v) => {
              setScope(v as Scope);
              setRefId("");
            }}
          >
            <SelectTrigger id="silence-scope" className="w-full">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {SCOPES.map((s) => (
                <SelectItem key={s} value={s}>
                  {n.scopes[s]}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </div>
        <div className="space-y-1.5">
          <Label htmlFor="silence-about">{n.silenceWhich}</Label>
          <Select value={refId} onValueChange={setRefId}>
            <SelectTrigger id="silence-about" className="w-full">
              <SelectValue />
            </SelectTrigger>
            <SelectContent className="max-h-72">
              {choices.map((c) => (
                <SelectItem key={c.id} value={String(c.id)}>
                  {scope === "rule" ? inLanguageOfPage(c.name) : c.name}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </div>
      </div>
      <PeriodFields id="silence" period={period} />
      <div className="space-y-1.5">
        <Label htmlFor="silence-reason">{n.reason}</Label>
        <Input id="silence-reason" value={reason} maxLength={255} placeholder={n.reasonExample} onChange={(e) => setReason(e.target.value)} />
      </div>
    </FormDialog>
  );
}

export function SilencesCard() {
  const { t } = useI18n();
  const n = t.notif;
  const utils = trpc.useUtils();
  const { canOperate } = useAccess();
  const silences = trpc.notifications.suppressions.useQuery();
  const now = Math.max(useNow(), silences.dataUpdatedAt);
  const end = trpc.notifications.endSuppression.useMutation({ onSettled: () => void utils.notifications.suppressions.invalidate() });
  const [adding, setAdding] = useState(false);
  return (
    <Card>
      <CardHeader>
        <CardTitle>{n.silencesTitle}</CardTitle>
        <CardDescription>{n.silencesHint}</CardDescription>
        {canOperate ? (
          <CardAction>
            <Button size="sm" onClick={() => setAdding(true)}>
              <Plus className="h-4 w-4" /> {t.common.add}
            </Button>
          </CardAction>
        ) : null}
      </CardHeader>
      <CardContent>
        <Table>
          <TableHeader>
            <TableRow>
              <TableHead>{n.silenceWhat}</TableHead>
              <TableHead>{n.from}</TableHead>
              <TableHead>{n.until}</TableHead>
              <TableHead>{n.reason}</TableHead>
              <TableHead>{t.common.status}</TableHead>
              {canOperate ? <TableHead /> : null}
            </TableRow>
          </TableHeader>
          <TableBody>
            {(silences.data ?? []).map((s) => (
              <TableRow key={s.id}>
                <TableCell>
                  <span className="text-muted-foreground">{n.scopes[s.scope]}:</span> {s.scope === "rule" ? inLanguageOfPage(s.about ?? "—") : (s.about ?? "—")}
                  <OwnerBadge of={s} />
                </TableCell>
                <TableCell className="text-sm whitespace-nowrap">{fmtTime(s.startsAt)}</TableCell>
                <TableCell className="text-sm whitespace-nowrap">{fmtTime(s.endsAt)}</TableCell>
                <TableCell className="min-w-40 text-sm whitespace-normal">
                  {s.reason}
                  {s.by ? <span className="block text-xs text-muted-foreground">{s.by}</span> : null}
                </TableCell>
                <TableCell>
                  <PeriodBadge of={s} now={now} />
                </TableCell>
                {canOperate ? (
                  <TableCell className="text-right">
                    {s.mayChange ? <EndButton of={s} now={now} pending={end.isPending} onEnd={() => end.mutate({ id: s.id })} /> : null}
                  </TableCell>
                ) : null}
              </TableRow>
            ))}
            {silences.data?.length === 0 ? (
              <TableRow>
                <TableCell colSpan={6} className="text-sm text-muted-foreground">
                  {n.silencesNone}
                </TableCell>
              </TableRow>
            ) : null}
          </TableBody>
        </Table>
      </CardContent>
      {adding ? <SilenceDialog onClose={() => setAdding(false)} /> : null}
    </Card>
  );
}
