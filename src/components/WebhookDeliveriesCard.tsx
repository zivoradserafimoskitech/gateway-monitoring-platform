// What has been sent to other systems, and how it went: the first question
// whenever two systems do not agree.
import { RotateCcw } from "lucide-react";
import { toast } from "sonner";
import { trpc, type Outputs } from "@/providers/trpc";
import { useAccess } from "@/hooks/use-access";
import { useI18n } from "@/i18n";
import { inLanguageOfPage } from "@/i18n/server-messages";
import { fmtTime } from "@/components/shared";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";

const COLOUR: Record<Outputs["webhooks"]["deliveries"][number]["status"], string> = {
  delivered: "bg-emerald-100 text-emerald-700 dark:bg-emerald-950 dark:text-emerald-300",
  pending: "bg-amber-100 text-amber-700 dark:bg-amber-950 dark:text-amber-300",
  dead: "bg-red-100 text-red-700 dark:bg-red-950 dark:text-red-300",
};

export function WebhookDeliveriesCard() {
  const { t } = useI18n();
  const w = t.webhooks;
  const { isAdmin } = useAccess();
  const utils = trpc.useUtils();
  const deliveries = trpc.webhooks.deliveries.useQuery({ limit: 50 }, { enabled: isAdmin, refetchInterval: 15_000 });
  const redeliver = trpc.webhooks.redeliver.useMutation({
    onSuccess: () => {
      void utils.webhooks.invalidate();
      toast.success(w.redelivered);
    },
  });
  if (!isAdmin) return null;
  return (
    <Card>
      <CardHeader>
        <CardTitle>{w.deliveriesTitle}</CardTitle>
        <CardDescription>{w.deliveriesHint}</CardDescription>
      </CardHeader>
      <CardContent>
        <Table>
          <TableHeader>
            <TableRow>
              <TableHead>{t.admin.when}</TableHead>
              <TableHead>{w.receiver}</TableHead>
              <TableHead>{w.event}</TableHead>
              <TableHead>{t.common.status}</TableHead>
              <TableHead />
            </TableRow>
          </TableHeader>
          <TableBody>
            {(deliveries.data ?? []).map((d) => (
              <TableRow key={d.id}>
                <TableCell className="text-xs whitespace-nowrap text-muted-foreground">{fmtTime(d.deliveredAt ?? d.createdAt)}</TableCell>
                <TableCell className="text-sm">{d.subscriptionName ?? "—"}</TableCell>
                <TableCell className="text-sm">
                  {w.eventNames[d.event]}
                  <code className="block text-xs text-muted-foreground">{d.event}</code>
                </TableCell>
                <TableCell className="min-w-40 text-xs whitespace-normal">
                  <span className={`rounded-full px-2 py-0.5 whitespace-nowrap ${COLOUR[d.status]}`}>{w.states[d.status]}</span>
                  {d.lastError ? <span className="mt-1 block break-words text-muted-foreground">{inLanguageOfPage(d.lastError)}</span> : null}
                  {d.status === "pending" && d.attempts > 0 ? (
                    <span className="mt-1 block text-muted-foreground">
                      {t.notif.nextTry.replace("{n}", String(d.attempts)).replace("{time}", fmtTime(d.nextAttemptAt))}
                    </span>
                  ) : null}
                </TableCell>
                <TableCell className="text-right">
                  {/* Only one that was given up: another would lose its turn. */}
                  {d.status === "dead" ? (
                    <Button size="sm" variant="outline" disabled={redeliver.isPending} onClick={() => redeliver.mutate({ ids: [d.id] })}>
                      <RotateCcw className="h-3 w-3" /> {w.redeliver}
                    </Button>
                  ) : null}
                </TableCell>
              </TableRow>
            ))}
            {deliveries.data?.length === 0 ? (
              <TableRow>
                <TableCell colSpan={5} className="text-sm text-muted-foreground">
                  {w.deliveriesNone}
                </TableCell>
              </TableRow>
            ) : null}
          </TableBody>
        </Table>
      </CardContent>
    </Card>
  );
}
