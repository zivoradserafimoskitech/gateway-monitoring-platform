// What planned work and silences have in common: a time from and until.
import { ConfirmButton } from "@/components/ConfirmButton";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import type { usePeriod } from "@/hooks/use-period";
import { useI18n } from "@/i18n";

export function PeriodFields({ id, period: p }: { id: string; period: ReturnType<typeof usePeriod> }) {
  const { t } = useI18n();
  return (
    <div className="space-y-1.5">
      <div className="grid gap-3 sm:grid-cols-2">
        <div className="space-y-1.5">
          <Label htmlFor={`${id}-from`}>{t.notif.from}</Label>
          <Input id={`${id}-from`} type="datetime-local" value={p.from} onChange={(e) => p.setFrom(e.target.value)} />
        </div>
        <div className="space-y-1.5">
          <Label htmlFor={`${id}-until`}>{t.notif.until}</Label>
          <Input id={`${id}-until`} type="datetime-local" value={p.until} aria-invalid={p.wrong} onChange={(e) => p.setUntil(e.target.value)} />
        </div>
      </div>
      {p.wrong ? <p className="text-xs text-red-600">{t.notif.periodWrong}</p> : null}
    </div>
  );
}

interface Period {
  startsAt: Date;
  endsAt: Date;
}

const stateOf = (p: Period, now: number) => (now < p.startsAt.getTime() ? "ahead" : now < p.endsAt.getTime() ? "now" : "over");

export function PeriodBadge({ of, now }: { of: Period; now: number }) {
  const { t } = useI18n();
  const state = stateOf(of, now);
  const colour = state === "now" ? "bg-amber-100 text-amber-700 dark:bg-amber-950 dark:text-amber-300" : "bg-muted text-muted-foreground";
  return <span className={`rounded-full px-2 py-0.5 text-xs whitespace-nowrap ${colour}`}>{t.notif.states[state]}</span>;
}

/** One that has begun is ended, and stays on record. One that has not is taken
 *  back. There is nothing to be done about one that is over. */
export function EndButton({ of, now, pending, onEnd }: { of: Period; now: number; pending: boolean; onEnd: () => void }) {
  const { t } = useI18n();
  const state = stateOf(of, now);
  if (state === "over") return null;
  const label = state === "now" ? t.notif.endNow : t.notif.takeBack;
  return (
    <ConfirmButton title={`${label}?`} description={state === "now" ? t.notif.endNowHint : t.notif.takeBackHint} confirmLabel={label} onConfirm={onEnd}>
      <Button size="sm" variant="outline" disabled={pending}>
        {label}
      </Button>
    </ConfirmButton>
  );
}
