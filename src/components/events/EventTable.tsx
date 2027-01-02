// What has happened, one event a line: when, what, where, who. On a phone all
// of it is in one column, one under the other.
import { Fragment, type ReactNode } from "react";
import { Link } from "react-router";
import { BellOff, BellRing, Bot, CircleDot, LockOpen, OctagonX, Send, UserCheck, type LucideIcon } from "lucide-react";
import { trpc } from "@/providers/trpc";
import { useAccess } from "@/hooks/use-access";
import { useEventWords, type Event } from "@/hooks/use-event-words";
import { useNow } from "@/hooks/use-now";
import { useI18n } from "@/i18n";
import { EmptyRow, SeverityBadge, fmtDate, fmtDay, fmtExact } from "@/components/shared";
import { SourceBadge } from "@/components/ems/parts";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { localDay } from "@/lib/time";
import { cn } from "@/lib/utils";
import type { EventKind, PlantEvent } from "@contracts/events";
import type { Level } from "@contracts/profiles";

const ICONS: Record<PlantEvent["what"]["type"], LucideIcon> = {
  state: CircleDot,
  raised: BellRing,
  acknowledged: UserCheck,
  over: BellOff,
  closed: BellOff,
  command: Send,
  stop: OctagonX,
  release: LockOpen,
};
const COLOURS: Record<Level, string> = {
  info: "text-muted-foreground",
  warning: "text-amber-600 dark:text-amber-400",
  critical: "text-red-600 dark:text-red-400",
};
const LEVELS: Level[] = ["critical", "warning"];

/** How serious it is. */
function levelOf({ what }: Event): Level {
  if (what.type === "state") return LEVELS.find((level) => what.come.some((s) => s.level === level)) ?? "info";
  return what.type === "raised" ? what.severity : what.type === "stop" ? "critical" : "info";
}

interface Props {
  events: Event[];
  /** Under a heading for each day; otherwise the day is beside the time. */
  byDay?: boolean;
  /** What is the same in every line is left out: on the page of a device where
   *  it was, in a list of one kind what kind it is. */
  where?: boolean;
  kind?: boolean;
  /** When there are none. */
  children: ReactNode;
}

export function EventTable({ events, byDay = false, where = true, kind: withKind = true, children }: Props) {
  const { t } = useI18n();
  const { wholePlatform } = useAccess();
  const w = t.events;
  const words = useEventWords();
  const now = useNow();
  const [today, yesterday] = [localDay(new Date(now)), localDay(new Date(now - 86_400_000))];
  const columns = 3 + Number(where) + Number(withKind);

  const place = (e: Event): ReactNode => {
    const name = words.deviceOf(e);
    const on = e.device ? (e.device.name === null ? null : `/meters/${e.device.id}`) : e.gateway && `/gateways/${e.gateway.id}`;
    const shown = name ?? e.gateway?.name ?? "—";
    const around = [wholePlatform ? e.organization?.name : null, e.site?.name].filter(Boolean).join(" · ");
    return (
      <>
        {on ? (
          <Link to={on} className="hover:underline">
            {shown}
          </Link>
        ) : (
          shown
        )}
        {around && <span className="text-xs text-muted-foreground md:block"><span className="md:hidden"> · </span>{around}</span>}
      </>
    );
  };
  const who = (e: Event): ReactNode => {
    const source = e.what.type === "command" && (e.kind === "automatic" || e.what.source !== null) && <SourceBadge source={e.what.source} />;
    if (!source && !e.by) return null;
    return (
      <span className="inline-flex flex-wrap items-center gap-x-2 gap-y-1">
        {e.by}
        {source}
      </span>
    );
  };

  return (
    <Table>
      <TableHeader className="hidden md:table-header-group">
        <TableRow>
          <TableHead>{t.chart.time}</TableHead>
          {withKind && <TableHead>{w.columns.kind}</TableHead>}
          {where && <TableHead>{w.where}</TableHead>}
          <TableHead>{w.what}</TableHead>
          <TableHead>{w.who}</TableHead>
        </TableRow>
      </TableHeader>
      <TableBody>
        {events.map((e, i) => {
          const day = localDay(e.at);
          const Icon = e.kind === "automatic" ? Bot : ICONS[e.what.type];
          const time = (
            <span className="text-xs tabular-nums text-muted-foreground">
              {!byDay && day !== today && <span className="mr-1 md:mr-0 md:block">{fmtDay(e.at)}</span>}
              {fmtExact(e.at)}
            </span>
          );
          const kind = (
            <span className="inline-flex items-center gap-2">
              <Icon className={cn("h-4 w-4 shrink-0", COLOURS[levelOf(e)])} aria-hidden />
              <span className="text-xs text-muted-foreground">{words.nameOf(e)}</span>
              {e.what.type === "raised" && <SeverityBadge severity={e.what.severity} />}
            </span>
          );
          const outcome = words.outcomeOf(e);
          const remark = words.remarkOf(e);
          const failed = "status" in e.what && (e.what.status === "failed" || e.what.status === "refused");
          const by = who(e);
          return (
            <Fragment key={e.id}>
              {byDay && (i === 0 || localDay(events[i - 1].at) !== day) && (
                <TableRow className="bg-muted/50">
                  <TableCell colSpan={columns} className="py-1.5 text-xs font-medium">
                    {day === today ? `${w.today}, ` : day === yesterday ? `${w.yesterday}, ` : ""}
                    {fmtDate(e.at)}
                  </TableCell>
                </TableRow>
              )}
              <TableRow>
                <TableCell className="hidden align-top md:table-cell">{time}</TableCell>
                {withKind && <TableCell className="hidden align-top md:table-cell">{kind}</TableCell>}
                {where && <TableCell className="hidden min-w-56 align-top whitespace-normal md:table-cell">{place(e)}</TableCell>}
                <TableCell className="align-top whitespace-normal md:w-full">
                  <div className="mb-1 flex items-center justify-between gap-2 md:hidden">
                    {kind}
                    {time}
                  </div>
                  <span title={words.remarkOf(e, true) ?? undefined}>{words.textOf(e)}</span>
                  {outcome && (
                    <span className={cn("text-xs", failed ? "font-medium text-red-600 dark:text-red-400" : "text-muted-foreground")}> — {outcome}</span>
                  )}
                  {remark && <span className="block text-xs text-muted-foreground">{remark}</span>}
                  {(where || by) && (
                    <div className="mt-1 flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-muted-foreground md:hidden">
                      {where && <span>{place(e)}</span>}
                      {by}
                    </div>
                  )}
                </TableCell>
                <TableCell className="hidden align-top md:table-cell">{by}</TableCell>
              </TableRow>
            </Fragment>
          );
        })}
        {events.length === 0 && <EmptyRow columns={columns}>{children}</EmptyRow>}
      </TableBody>
    </Table>
  );
}

/** The newest, of one device or of all, as they happen. */
export function NewestEvents({ kinds, meterId, limit = 10 }: { kinds: EventKind[]; meterId?: number; limit?: number }) {
  const { t } = useI18n();
  const list = trpc.events.list.useQuery({ kinds, meterId, limit }, { refetchInterval: 5_000 });
  return (
    <EventTable events={list.data?.events ?? []} where={meterId === undefined} kind={kinds.length > 1}>
      {list.isPending ? t.common.loading : t.common.noData}
    </EventTable>
  );
}
