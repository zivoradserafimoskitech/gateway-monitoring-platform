// Every message about an alarm: whether it arrived, and why not.
import { useState } from "react";
import { trpc, type Outputs } from "@/providers/trpc";
import { useI18n } from "@/i18n";
import { inLanguageOfPage } from "@/i18n/server-messages";
import { fmtTime } from "@/components/shared";
import { Card, CardAction, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";

type Status = Outputs["notifications"]["deliveries"][number]["status"];

const COLOUR: Record<Status, string> = {
  sent: "bg-emerald-100 text-emerald-700 dark:bg-emerald-950 dark:text-emerald-300",
  pending: "bg-amber-100 text-amber-700 dark:bg-amber-950 dark:text-amber-300",
  failed: "bg-red-100 text-red-700 dark:bg-red-950 dark:text-red-300",
  skipped: "bg-muted text-muted-foreground",
};

export function MessagesCard() {
  const { t } = useI18n();
  const n = t.notif;
  const [limit, setLimit] = useState("50");
  const messages = trpc.notifications.deliveries.useQuery({ limit: Number(limit) }, { refetchInterval: 15_000 });
  return (
    <Card>
      <CardHeader>
        <CardTitle>{n.messagesTitle}</CardTitle>
        <CardDescription>{n.messagesHint}</CardDescription>
        <CardAction>
          <Select value={limit} onValueChange={setLimit}>
            <SelectTrigger aria-label={t.admin.rows}>
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {["25", "50", "100", "200"].map((rows) => (
                <SelectItem key={rows} value={rows}>
                  {rows} {t.admin.rows}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </CardAction>
      </CardHeader>
      <CardContent>
        <Table>
          <TableHeader>
            <TableRow>
              <TableHead>{t.admin.when}</TableHead>
              <TableHead>{n.channel}</TableHead>
              <TableHead>{n.message}</TableHead>
              <TableHead>{t.common.status}</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {(messages.data ?? []).map((m) => (
              <TableRow key={m.id}>
                <TableCell className="text-xs whitespace-nowrap text-muted-foreground">{fmtTime(m.sentAt ?? m.createdAt)}</TableCell>
                <TableCell className="text-sm">
                  {m.channelName ?? "—"}
                  {m.channelType ? <span className="block text-xs text-muted-foreground">{n.types[m.channelType]}</span> : null}
                </TableCell>
                <TableCell className="min-w-64 max-w-xl text-sm whitespace-normal">
                  <span className="text-muted-foreground">{n.kinds[m.kind]}:</span> {m.alarm ? inLanguageOfPage(m.alarm) : "—"}
                </TableCell>
                <TableCell className="min-w-40 text-xs whitespace-normal">
                  <span className={`rounded-full px-2 py-0.5 whitespace-nowrap ${COLOUR[m.status]}`}>{n.messageStates[m.status]}</span>
                  {m.error ? <span className="mt-1 block break-words text-muted-foreground">{inLanguageOfPage(m.error)}</span> : null}
                  {m.status === "pending" && m.attempts > 0 ? (
                    <span className="mt-1 block text-muted-foreground">
                      {n.nextTry.replace("{n}", String(m.attempts)).replace("{time}", m.nextAttemptAt ? fmtTime(m.nextAttemptAt) : "—")}
                    </span>
                  ) : null}
                </TableCell>
              </TableRow>
            ))}
            {messages.data?.length === 0 ? (
              <TableRow>
                <TableCell colSpan={4} className="text-sm text-muted-foreground">
                  {n.messagesNone}
                </TableCell>
              </TableRow>
            ) : null}
          </TableBody>
        </Table>
      </CardContent>
    </Card>
  );
}
