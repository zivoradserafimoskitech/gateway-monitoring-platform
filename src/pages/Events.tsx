// What has happened, as one list. What is chosen stands in the address, so that
// it can be linked to: /events?device=7&kinds=state,alarm&from=2026-12-01
import { useState } from "react";
import { useSearchParams } from "react-router";
import { keepPreviousData } from "@tanstack/react-query";
import { ArrowUp, Check, Download, Loader2 } from "lucide-react";
import { toast } from "sonner";
import { trpc } from "@/providers/trpc";
import { useAccess } from "@/hooks/use-access";
import { useEventWords, type Event } from "@/hooks/use-event-words";
import { useI18n } from "@/i18n";
import { AboutSelect, type About } from "@/components/AboutSelect";
import { EventTable } from "@/components/events/EventTable";
import { Button } from "@/components/ui/button";
import { Card, CardContent } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { downloadCsv } from "@/lib/csv";
import { browserTimezone, localDay } from "@/lib/time";
import { cn } from "@/lib/utils";
import { EVENT_KINDS, type EventKind } from "@contracts/events";
import { addDays, isDate, startOfDay, tzOffsetMs } from "@contracts/tz";

const PAGE = 100;
/** One file, in pages of the largest size the server gives. */
const FILE_PAGE = 500;
const FILE_MAX = 50_000;
/** What the platform does by itself would bury the rest: a battery that shaves
 *  a peak gets a new setpoint every few seconds. */
const USUAL: EventKind[] = ["state", "alarm", "command"];

const number = (text: string | null): number | undefined => (text && /^\d{1,15}$/.test(text) ? Number(text) : undefined);
const date = (text: string | null): string => (text && isDate(text) ? text : "");

/** What the address says, and how to change it. */
function useChoice() {
  const [params, setParams] = useSearchParams();
  const [meterId, siteId] = [number(params.get("device")), number(params.get("site"))];
  const about: About = meterId !== undefined ? { meterId } : siteId !== undefined ? { siteId } : {};
  const named = params.get("kinds")?.split(",") ?? USUAL;
  const kinds = EVENT_KINDS.filter((k) => (named as string[]).includes(k));
  const change = (next: Record<string, string | undefined>) =>
    setParams(
      (p) => {
        for (const [key, value] of Object.entries(next)) {
          if (value) p.set(key, value);
          else p.delete(key);
        }
        return p;
      },
      { replace: true },
    );
  return { about, kinds: kinds.length > 0 ? kinds : USUAL, from: date(params.get("from")), to: date(params.get("to")), change };
}

export default function Events() {
  const { t } = useI18n();
  const w = t.events;
  const { wholePlatform } = useAccess();
  const words = useEventWords();
  const utils = trpc.useUtils();
  const { about, kinds, from, to, change } = useChoice();
  const [saving, setSaving] = useState(false);

  // Days as the person at the screen means them, the last one included.
  const zone = browserTimezone();
  const filter = {
    ...about,
    kinds,
    from: from ? new Date(startOfDay(zone, from)) : undefined,
    to: to ? new Date(startOfDay(zone, addDays(to, 1))) : undefined,
  };
  const list = trpc.events.list.useInfiniteQuery(
    { ...filter, limit: PAGE },
    {
      getNextPageParam: (last) => last.next ?? undefined,
      placeholderData: keepPreviousData,
      // Whoever reads what was before is not disturbed.
      refetchInterval: (query) => ((query.state.data?.pages.length ?? 0) > 1 ? false : 5_000),
    },
  );
  const events = list.data?.pages.flatMap((p) => p.events) ?? [];
  const further = (list.data?.pages.length ?? 0) > 1;

  const save = async () => {
    setSaving(true);
    try {
      const all: Event[] = [];
      let cursor: string | undefined;
      do {
        const page = await utils.client.events.list.query({ ...filter, limit: FILE_PAGE, cursor });
        all.push(...page.events);
        cursor = page.next ?? undefined;
      } while (cursor !== undefined && all.length < FILE_MAX);
      if (cursor !== undefined) toast.warning(w.fileTooShort.replace("{n}", String(all.length)));
      const clock = (ms: number) => new Date(ms).toISOString().slice(0, 23).replace("T", " ");
      const c = w.columns;
      downloadCsv(
        `${w.title} ${from || localDay(all.at(-1)?.at)} ${to || localDay()}.csv`,
        [c.utc, c.local, c.kind, c.device, t.meters.gateway, t.common.site, ...(wholePlatform ? [t.orgs.one] : []), w.what, c.outcome, c.remark, w.who],
        all.map((e) => [
          clock(e.at.getTime()),
          e.site ? clock(e.at.getTime() + tzOffsetMs(e.site.timezone, e.at)) : "",
          words.nameOf(e),
          words.deviceOf(e),
          e.gateway?.name,
          e.site?.name,
          ...(wholePlatform ? [e.organization?.name] : []),
          words.textOf(e),
          words.outcomeOf(e),
          words.remarkOf(e, true),
          e.by ?? (e.what.type === "command" && e.what.source ? t.ems.sources[e.what.source] : ""),
        ]),
      );
    } catch (e) {
      toast.error(e instanceof Error ? e.message : String(e));
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h1 className="text-2xl font-bold tracking-tight">{w.title}</h1>
          <p className="text-sm text-muted-foreground">{w.subtitle}</p>
        </div>
        <Button variant="outline" disabled={saving || events.length === 0} onClick={() => void save()}>
          {saving ? <Loader2 className="h-4 w-4 animate-spin" /> : <Download className="h-4 w-4" />} {t.common.exportCsv}
        </Button>
      </div>

      <div className="flex flex-wrap items-end gap-3">
        <AboutSelect
          id="events-about"
          all={w.everything}
          value={about}
          onChange={(next) => change({ device: "meterId" in next ? String(next.meterId) : undefined, site: "siteId" in next ? String(next.siteId) : undefined })}
        />
        <div className="space-y-1.5">
          <Label htmlFor="events-from">{t.reports.from}</Label>
          <Input id="events-from" type="date" className="w-40" value={from} max={to || undefined} onChange={(e) => change({ from: e.target.value })} />
        </div>
        <div className="space-y-1.5">
          <Label htmlFor="events-to">{t.reports.to}</Label>
          <Input id="events-to" type="date" className="w-40" value={to} min={from || undefined} onChange={(e) => change({ to: e.target.value })} />
        </div>
        <div className="flex flex-wrap gap-1.5" role="group" aria-label={w.what}>
          {EVENT_KINDS.map((k) => {
            const on = kinds.includes(k);
            return (
              <Button
                key={k}
                variant={on ? "secondary" : "outline"}
                aria-pressed={on}
                className={cn(!on && "text-muted-foreground")}
                // One of them has to stay.
                disabled={on && kinds.length === 1}
                onClick={() => change({ kinds: EVENT_KINDS.filter((other) => (other === k ? !on : kinds.includes(other))).join(",") })}
              >
                {on && <Check className="h-4 w-4" />} {w.kinds[k]}
              </Button>
            );
          })}
        </div>
      </div>

      {list.error && !list.isFetching ? (
        <p className="rounded-md border border-red-200 bg-red-50 p-3 text-sm text-red-800 dark:border-red-900 dark:bg-red-950 dark:text-red-200">{list.error.message}</p>
      ) : (
        <Card>
          <CardContent className={cn("space-y-3 transition-opacity", list.isPlaceholderData && "opacity-60")}>
            <EventTable events={events} byDay>
              {list.isPending ? t.common.loading : w.none}
            </EventTable>
            <div className="flex flex-wrap gap-2">
              {list.hasNextPage && (
                <Button variant="outline" size="sm" disabled={list.isFetchingNextPage} onClick={() => void list.fetchNextPage()}>
                  {list.isFetchingNextPage && <Loader2 className="h-4 w-4 animate-spin" />} {t.common.more}
                </Button>
              )}
              {further && (
                <Button
                  variant="ghost"
                  size="sm"
                  onClick={() => {
                    void utils.events.list.reset();
                    window.scrollTo({ top: 0 });
                  }}
                >
                  <ArrowUp className="h-4 w-4" /> {w.newest}
                </Button>
              )}
            </div>
          </CardContent>
        </Card>
      )}
    </div>
  );
}
