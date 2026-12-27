import { trpc, type Outputs } from "@/providers/trpc";
import { useAccess } from "@/hooks/use-access";
import { useI18n } from "@/i18n";
import { inLanguageOfPage } from "@/i18n/server-messages";
import { fmtTime, SeverityBadge } from "@/components/shared";
import { Button } from "@/components/ui/button";
import { Card, CardContent } from "@/components/ui/card";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";

type Alarm = Outputs["alarms"]["list"][number];

export function AlarmsTable({ status }: { status: Alarm["status"] }) {
  const { t } = useI18n();
  const a = t.alarms;
  const { canOperate, wholePlatform } = useAccess();
  const utils = trpc.useUtils();
  const list = trpc.alarms.list.useQuery({ status, limit: 200 }, { refetchInterval: 5000 });
  const changed = { onSettled: () => void utils.alarms.invalidate() };
  const acknowledge = trpc.alarms.acknowledge.useMutation(changed);
  const close = trpc.alarms.resolve.useMutation(changed);
  const busy = (id: number) => [acknowledge, close].some((m) => m.isPending && m.variables.id === id);

  const over = status === "resolved";
  const acts = canOperate && !over;
  return (
    <Card>
      <CardContent>
        <Table>
          <TableHeader>
            <TableRow>
              <TableHead>{a.severity}</TableHead>
              <TableHead>{a.alarm}</TableHead>
              <TableHead>{a.where}</TableHead>
              <TableHead>{a.since}</TableHead>
              {status !== "active" ? <TableHead>{over ? a.until : t.common.acknowledged}</TableHead> : null}
              {acts ? <TableHead className="text-right">{t.common.actions}</TableHead> : null}
            </TableRow>
          </TableHeader>
          <TableBody>
            {(list.data ?? []).map((row) => (
              <TableRow key={row.id}>
                <TableCell>
                  <SeverityBadge severity={row.severity} />
                </TableCell>
                <TableCell className="min-w-64 max-w-xl text-sm whitespace-normal">
                  {inLanguageOfPage(row.message)}
                  {/* Raised and on record; only nobody has been called. */}
                  {row.suppressedReason ? (
                    <span className="mt-0.5 block text-xs text-muted-foreground">
                      {a.nobodyCalled} {inLanguageOfPage(row.suppressedReason)}
                    </span>
                  ) : null}
                </TableCell>
                <TableCell className="text-sm">
                  {(row.meterId !== null ? row.meterName : row.gatewayName) ?? "—"}
                  <span className="block text-xs text-muted-foreground">{[wholePlatform ? row.orgName : null, row.siteName].filter(Boolean).join(" · ")}</span>
                </TableCell>
                <TableCell className="text-xs whitespace-nowrap">{fmtTime(row.triggeredAt)}</TableCell>
                {status !== "active" ? (
                  <TableCell className="text-xs whitespace-nowrap">
                    {fmtTime(over ? row.resolvedAt : row.acknowledgedAt)}
                    <span className="block text-muted-foreground">{over ? (row.resolvedBy === null ? a.byItself : row.resolvedByName) : row.acknowledgedByName}</span>
                  </TableCell>
                ) : null}
                {acts ? (
                  <TableCell>
                    <div className="flex justify-end gap-1">
                      {row.status === "active" ? (
                        <Button size="sm" variant="outline" title={a.acknowledgeHint} disabled={busy(row.id)} onClick={() => acknowledge.mutate({ id: row.id })}>
                          {a.acknowledge}
                        </Button>
                      ) : null}
                      <Button size="sm" variant="ghost" title={a.closeHint} disabled={busy(row.id)} onClick={() => close.mutate({ id: row.id })}>
                        {t.common.close}
                      </Button>
                    </div>
                  </TableCell>
                ) : null}
              </TableRow>
            ))}
            {list.data?.length === 0 ? (
              <TableRow>
                <TableCell colSpan={6} className="py-10 text-center text-sm text-muted-foreground">
                  {a.none}
                </TableCell>
              </TableRow>
            ) : null}
          </TableBody>
        </Table>
      </CardContent>
    </Card>
  );
}
