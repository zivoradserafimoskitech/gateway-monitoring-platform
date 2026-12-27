// Work that is known beforehand: no alarms from there meanwhile.
import { useState } from "react";
import { Plus } from "lucide-react";
import { toast } from "sonner";
import { trpc } from "@/providers/trpc";
import { useAccess } from "@/hooks/use-access";
import { useNow } from "@/hooks/use-now";
import { useOwner } from "@/hooks/use-owner";
import { usePeriod } from "@/hooks/use-period";
import { useI18n } from "@/i18n";
import { FormDialog } from "@/components/FormDialog";
import { OwnerBadge, OwnerField } from "@/components/Owner";
import { fmtTime } from "@/components/shared";
import { Button } from "@/components/ui/button";
import { Card, CardAction, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { EndButton, PeriodBadge, PeriodFields } from "./parts";

const ALL = "all";

function WorkDialog({ onClose }: { onClose: () => void }) {
  const { t } = useI18n();
  const n = t.notif;
  const utils = trpc.useUtils();
  const sites = trpc.sites.list.useQuery();
  const [siteId, setSiteId] = useState(ALL);
  const owner = useOwner({ everybody: true });
  const period = usePeriod();
  const [note, setNote] = useState("");
  const create = trpc.notifications.createMaintenance.useMutation({
    onSuccess: () => {
      void utils.notifications.maintenance.invalidate();
      toast.success(t.common.saved);
      onClose();
    },
  });
  return (
    <FormDialog
      title={n.addWork}
      hint={n.workHint}
      action={t.common.add}
      ready={period.ok && (siteId !== ALL || owner.known)}
      pending={create.isPending}
      onClose={onClose}
      onConfirm={() =>
        create.mutate({
          ...(siteId === ALL ? { orgId: owner.owner } : { siteId: Number(siteId) }),
          startsAt: period.startsAt!,
          endsAt: period.endsAt!,
          note: note.trim() || undefined,
        })
      }
    >
      <div className="space-y-1.5">
        <Label htmlFor="work-site">{t.common.site}</Label>
        <Select value={siteId} onValueChange={setSiteId}>
          <SelectTrigger id="work-site" className="w-full">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value={ALL}>{n.allSites}</SelectItem>
            {(sites.data ?? []).map((s) => (
              <SelectItem key={s.id} value={String(s.id)}>
                {s.name}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
      </div>
      {siteId === ALL ? <OwnerField id="work-owner" choice={owner} /> : null}
      <PeriodFields id="work" period={period} />
      <div className="space-y-1.5">
        <Label htmlFor="work-note">{n.note}</Label>
        <Input id="work-note" value={note} maxLength={500} onChange={(e) => setNote(e.target.value)} />
      </div>
    </FormDialog>
  );
}

export function PlannedWorkCard() {
  const { t } = useI18n();
  const n = t.notif;
  const utils = trpc.useUtils();
  const { canOperate } = useAccess();
  const windows = trpc.notifications.maintenance.useQuery();
  // What has just been ended is over, and not when the clock next moves on.
  const now = Math.max(useNow(), windows.dataUpdatedAt);
  const end = trpc.notifications.endMaintenance.useMutation({ onSettled: () => void utils.notifications.maintenance.invalidate() });
  const [adding, setAdding] = useState(false);
  return (
    <Card>
      <CardHeader>
        <CardTitle>{n.workTitle}</CardTitle>
        <CardDescription>{n.workHint}</CardDescription>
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
              <TableHead>{t.common.site}</TableHead>
              <TableHead>{n.from}</TableHead>
              <TableHead>{n.until}</TableHead>
              <TableHead>{n.note}</TableHead>
              <TableHead>{t.common.status}</TableHead>
              {canOperate ? <TableHead /> : null}
            </TableRow>
          </TableHeader>
          <TableBody>
            {(windows.data ?? []).map((w) => (
              <TableRow key={w.id}>
                <TableCell>
                  {w.siteName ?? n.allSites}
                  <OwnerBadge of={w} />
                </TableCell>
                <TableCell className="text-sm whitespace-nowrap">{fmtTime(w.startsAt)}</TableCell>
                <TableCell className="text-sm whitespace-nowrap">{fmtTime(w.endsAt)}</TableCell>
                <TableCell className="text-sm text-muted-foreground">{w.note ?? "—"}</TableCell>
                <TableCell>
                  <PeriodBadge of={w} now={now} />
                </TableCell>
                {canOperate ? (
                  <TableCell className="text-right">
                    {w.mayChange ? <EndButton of={w} now={now} pending={end.isPending} onEnd={() => end.mutate({ id: w.id })} /> : null}
                  </TableCell>
                ) : null}
              </TableRow>
            ))}
            {windows.data?.length === 0 ? (
              <TableRow>
                <TableCell colSpan={6} className="text-sm text-muted-foreground">
                  {n.workNone}
                </TableCell>
              </TableRow>
            ) : null}
          </TableBody>
        </Table>
      </CardContent>
      {adding ? <WorkDialog onClose={() => setAdding(false)} /> : null}
    </Card>
  );
}
