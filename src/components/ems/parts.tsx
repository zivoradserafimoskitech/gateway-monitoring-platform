// Small pieces that the energy screens share.
import type { ControlSource } from "@contracts/ems";
import { fmt, fmtClock } from "@/components/shared";
import { useI18n } from "@/i18n";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";

/** Power of a battery in words: a sign alone is read the wrong way round by
 *  half of the people. */
export function BatteryPower({ kw }: { kw: number }) {
  const { t } = useI18n();
  if (kw === 0) return <span className="text-muted-foreground">{t.emsPlan.idle}</span>;
  return (
    <span className={kw > 0 ? "text-amber-600 dark:text-amber-400" : "text-emerald-600 dark:text-emerald-400"}>
      {fmt(Math.abs(kw), 1)} kW {kw > 0 ? t.emsPlan.discharge : t.emsPlan.charge}
    </span>
  );
}

const SOURCE_COLOUR: Record<ControlSource, string> = {
  stop: "bg-red-100 text-red-700 dark:bg-red-950 dark:text-red-300",
  grid: "bg-violet-100 text-violet-700 dark:bg-violet-950 dark:text-violet-300",
  peak: "bg-amber-100 text-amber-700 dark:bg-amber-950 dark:text-amber-300",
  plan: "bg-blue-100 text-blue-700 dark:bg-blue-950 dark:text-blue-300",
  schedule: "bg-emerald-100 text-emerald-700 dark:bg-emerald-950 dark:text-emerald-300",
  release: "bg-muted text-muted-foreground",
};

export function SourceBadge({ source }: { source: ControlSource | null }) {
  const { t } = useI18n();
  return (
    <span className={`whitespace-nowrap rounded px-1.5 py-0.5 text-xs font-medium ${SOURCE_COLOUR[source ?? "release"]}`}>
      {source ? t.ems.sources[source] : t.emsPage.originOther}
    </span>
  );
}

export interface PlanRow {
  /** Epoch ms. */
  from: number;
  to: number;
  kw: number;
  price?: { importPrice: number } | null;
  /** State of charge at its end. */
  socPct?: number;
}

/** A plan as a list of times. Rows with the same power are one row, whatever
 *  the price does meanwhile; the one that is under way now is marked. */
export function PlanTable({ rows, now, currency }: { rows: PlanRow[]; now: number; currency?: string | null }) {
  const { t } = useI18n();
  const merged: Array<PlanRow & { prices: number[] }> = [];
  for (const r of rows) {
    const last = merged.at(-1);
    const prices = r.price ? [r.price.importPrice] : [];
    if (last && last.kw === r.kw && last.to === r.from) {
      Object.assign(last, { to: r.to, socPct: r.socPct, prices: [...last.prices, ...prices] });
    } else merged.push({ ...r, prices });
  }
  const priced = currency !== undefined;
  return (
    <Table>
      <TableHeader>
        <TableRow>
          <TableHead>{t.emsPlan.time}</TableHead>
          <TableHead>{t.emsPlan.setpoint}</TableHead>
          {priced && (
            <>
              <TableHead>{t.tariff.price}</TableHead>
              <TableHead>{t.tariff.socAfter}</TableHead>
            </>
          )}
        </TableRow>
      </TableHeader>
      <TableBody>
        {merged.map((r) => {
          const [low, high] = [Math.min(...r.prices), Math.max(...r.prices)];
          return (
            <TableRow key={r.from} className={r.from <= now && now < r.to ? "bg-muted/50 font-medium" : undefined}>
              <TableCell className="whitespace-nowrap text-sm">
                {t.ems.dayLabels[new Date(r.from).getDay()]} {fmtClock(r.from)} – {fmtClock(r.to)}
              </TableCell>
              <TableCell className="whitespace-nowrap text-sm">
                <BatteryPower kw={r.kw} />
              </TableCell>
              {priced && (
                <>
                  <TableCell className="whitespace-nowrap text-sm text-muted-foreground">
                    {r.prices.length === 0 ? "—" : `${fmt(low, 4)}${high > low ? ` – ${fmt(high, 4)}` : ""} ${currency ?? ""}`}
                  </TableCell>
                  <TableCell className="text-sm text-muted-foreground">{r.socPct === undefined ? "—" : `${fmt(r.socPct, 0)} %`}</TableCell>
                </>
              )}
            </TableRow>
          );
        })}
      </TableBody>
    </Table>
  );
}
