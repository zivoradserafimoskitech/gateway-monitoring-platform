// The plan that a battery follows now, or will follow next, and those before
// it. Plans come from the built-in optimizer or through the REST API.
import { trpc } from "@/providers/trpc";
import { useI18n } from "@/i18n";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { fmtTime } from "@/components/shared";
import { CalendarClock } from "lucide-react";
import { PlanTable } from "./parts";

/** Rows of the running plan that are shown: what comes next is enough. */
const SHOWN = 8;

export function EmsPlanCard({ meterId }: { meterId: number }) {
  const { t } = useI18n();
  const plans = trpc.ems.plans.useQuery({ meterId, limit: 10 }, { refetchInterval: 15000 });

  // "Now" as of the last successful fetch. Calling Date.now() during render is
  // impure — it changes on every re-render — and react-query already records
  // when the data was read, which is the instant these rows describe anyway.
  const now = plans.dataUpdatedAt;
  const rows = plans.data ?? [];
  const usable = rows.filter((p) => p.status === "active" && p.validTo.getTime() > now);
  const active = usable.find((p) => p.validFrom.getTime() <= now) ?? usable.at(-1);
  const history = rows.filter((p) => p !== active).slice(0, 5);
  const from = (source: string) => (source === "tariff-optimizer" ? t.emsPlan.builtIn : source);

  const steps = (active?.setpoints ?? []).map((s, i, all) => ({
    from: Date.parse(s.ts),
    to: all[i + 1] ? Date.parse(all[i + 1].ts) : active!.validTo.getTime(),
    kw: s.kw,
  }));

  return (
    <Card>
      <CardHeader>
        <CardTitle className="flex items-center gap-2 text-base">
          <CalendarClock className="h-4 w-4" /> {t.emsPlan.title}
        </CardTitle>
      </CardHeader>
      <CardContent className="space-y-3">
        {!active && <p className="text-sm text-muted-foreground">{t.emsPlan.empty}</p>}
        {active && (
          <>
            <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-sm">
              <span className="rounded bg-emerald-100 px-1.5 py-0.5 text-xs font-medium text-emerald-800 dark:bg-emerald-950 dark:text-emerald-300">
                {t.emsPlan.active}
              </span>
              <span>{from(active.source)}</span>
              <span className="text-xs text-muted-foreground">
                {fmtTime(active.validFrom)} → {fmtTime(active.validTo)}
              </span>
              {(active.minSoc !== null || active.maxSoc !== null) && (
                <span className="text-xs text-muted-foreground">
                  SoC {active.minSoc ?? 0}–{active.maxSoc ?? 100} %
                </span>
              )}
            </div>
            <PlanTable rows={steps.filter((s) => s.to > now).slice(0, SHOWN)} now={now} />
          </>
        )}
        {history.length > 0 && (
          <div>
            <h3 className="mb-1 text-xs font-medium uppercase tracking-wide text-muted-foreground">{t.emsPlan.history}</h3>
            <div className="space-y-0.5">
              {history.map((p) => (
                <div key={p.id} className="flex flex-wrap items-center gap-x-3 text-xs text-muted-foreground">
                  <span className="rounded bg-muted px-1.5 py-0.5">{t.emsPlan.statuses[p.status]}</span>
                  <span>{from(p.source)}</span>
                  <span>
                    {fmtTime(p.validFrom)} → {fmtTime(p.validTo)}
                  </span>
                </div>
              ))}
            </div>
          </div>
        )}
      </CardContent>
    </Card>
  );
}
