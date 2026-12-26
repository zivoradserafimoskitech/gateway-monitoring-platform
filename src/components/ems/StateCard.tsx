// What the energy controller wants from each device at this moment, for whom,
// and whether the device has it.
import type { ReactNode } from "react";
import { trpc } from "@/providers/trpc";
import { useI18n } from "@/i18n";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { fmt, fmtClock, fmtTime } from "@/components/shared";
import { Gauge } from "lucide-react";
import { BatteryPower, SourceBadge } from "./parts";

export function StateCard() {
  const { t } = useI18n();
  const state = trpc.ems.state.useQuery(undefined, { refetchInterval: 10_000 });
  const rows = state.data ?? [];

  const outcome = (r: (typeof rows)[number]): ReactNode => {
    const [text, colour] =
      r.controlLockedAt && r.status === "ok"
        ? [t.ems.sources.stop, "text-red-600 dark:text-red-400"]
        : r.status === "ok"
          ? [t.ems.statusOk, "text-emerald-600 dark:text-emerald-400"]
          : r.status === "manual"
            ? [t.ems.statusManual, "text-muted-foreground"]
            : [r.status === "failed" ? t.ems.statusFailed : t.ems.statusRejected, "text-red-600 dark:text-red-400"];
    return (
      <>
        <span className={`font-medium ${colour}`}>{text}</span>
        {(r.status === "failed" || r.status === "rejected") && r.nextRetryAt && (
          <span className="text-xs text-muted-foreground">
            {" "}
            · {t.ems.nextTry} {fmtClock(r.nextRetryAt)}
          </span>
        )}
        {(r.blocked || r.reason) && (
          <p className="max-w-md whitespace-normal text-xs text-muted-foreground">
            {r.blocked ? t.ems.blocked[r.blocked] : r.reason}
          </p>
        )}
      </>
    );
  };

  return (
    <Card>
      <CardHeader>
        <CardTitle className="flex items-center gap-2">
          <Gauge className="h-4 w-4" /> {t.ems.stateTitle}
        </CardTitle>
        <CardDescription>{t.ems.stateHint}</CardDescription>
      </CardHeader>
      <CardContent>
        {rows.length === 0 ? (
          <p className="text-sm text-muted-foreground">{t.ems.stateEmpty}</p>
        ) : (
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>{t.emsPage.meter}</TableHead>
                <TableHead>{t.emsPlan.setpoint}</TableHead>
                <TableHead>{t.ems.askedBy}</TableHead>
                <TableHead>{t.common.status}</TableHead>
                <TableHead>{t.ems.since}</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {rows.map((r) => (
                <TableRow key={`${r.meterId}/${r.channel}`}>
                  <TableCell className="font-medium">{r.meterName}</TableCell>
                  <TableCell className="whitespace-nowrap text-sm">
                    {r.channel === "power" ? (
                      <BatteryPower kw={r.target} />
                    ) : r.target >= 100 ? (
                      <span className="text-muted-foreground">{t.ems.notLimited}</span>
                    ) : (
                      `${t.ems.limitedTo} ${fmt(r.target, 0)} %`
                    )}
                  </TableCell>
                  <TableCell>
                    <SourceBadge source={r.source} />
                  </TableCell>
                  <TableCell className="text-sm">{outcome(r)}</TableCell>
                  <TableCell className="whitespace-nowrap text-xs text-muted-foreground">{fmtTime(r.changedAt)}</TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        )}
      </CardContent>
    </Card>
  );
}
