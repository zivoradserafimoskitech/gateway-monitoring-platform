// §9.3: what electricity costs — by time of use, or prices that follow the
// market. The optimizer plans the batteries by it (OptimizerCard).
import { useState } from "react";
import { trpc } from "@/providers/trpc";
import { useAccess } from "@/hooks/use-access";
import { useI18n } from "@/i18n";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { ConfirmButton } from "@/components/ConfirmButton";
import { fmt, fmtTime } from "@/components/shared";
import { ALL_DAYS, WeekdayPicker, Weekdays } from "@/components/Weekdays";
import { readNumber } from "@/lib/number";
import { browserTimezone, hhmmToMin, minToHhmm } from "@/lib/time";
import { Loader2, Plus, Receipt, Upload } from "lucide-react";
import { toast } from "sonner";
import { PriceImport } from "./PriceImport";

const ALL_SITES = "all";

export function TariffCard() {
  const { t } = useI18n();
  const { canConfigure } = useAccess();
  const utils = trpc.useUtils();
  const tariffs = trpc.ems.tariffs.list.useQuery();
  const sites = trpc.sites.list.useQuery();

  const [name, setName] = useState("");
  const [siteId, setSiteId] = useState(ALL_SITES);
  const [currency, setCurrency] = useState("EUR");
  const [tz, setTz] = useState(browserTimezone);

  const [open, setOpen] = useState<{ tariffId: number; form: "period" | "prices" } | null>(null);
  const toggle = (tariffId: number, form: "period" | "prices") =>
    setOpen((o) => (o?.tariffId === tariffId && o.form === form ? null : { tariffId, form }));
  const [pLabel, setPLabel] = useState("");
  const [pFrom, setPFrom] = useState("17:00");
  const [pTo, setPTo] = useState("21:00");
  const [pDays, setPDays] = useState(ALL_DAYS);
  const [pImport, setPImport] = useState("0.25");
  const [pExport, setPExport] = useState("");

  const invalidate = () => {
    void utils.ems.tariffs.list.invalidate();
    void utils.ems.economics.preview.invalidate();
  };
  const create = trpc.ems.tariffs.create.useMutation({
    onSuccess: () => {
      invalidate();
      setName("");
      toast.success(t.tariff.created);
    },
    onError: (e) => toast.error(e.message),
  });
  const remove = trpc.ems.tariffs.remove.useMutation({
    onSuccess: () => {
      invalidate();
      toast.success(t.tariff.removed);
    },
    onError: (e) => toast.error(e.message),
  });
  const addPeriod = trpc.ems.tariffs.addPeriod.useMutation({
    onSuccess: () => {
      invalidate();
      toast.success(t.tariff.periodAdded);
    },
    onError: (e) => toast.error(e.message),
  });
  const removePeriod = trpc.ems.tariffs.removePeriod.useMutation({ onSuccess: invalidate, onError: (e) => toast.error(e.message) });
  const rows = tariffs.data ?? [];

  return (
      <Card>
        <CardHeader>
          <CardTitle className="flex items-center gap-2">
            <Receipt className="h-4 w-4" /> {t.tariff.title}
          </CardTitle>
          <CardDescription>{t.tariff.hint}</CardDescription>
        </CardHeader>
        <CardContent className="space-y-4">
          {canConfigure && (
            <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-5">
              <div className="space-y-1.5">
                <Label htmlFor="tariff-name">{t.tariff.name}</Label>
                <Input id="tariff-name" value={name} onChange={(e) => setName(e.target.value)} />
              </div>
              <div className="space-y-1.5">
                <Label>{t.tariff.site}</Label>
                <Select value={siteId} onValueChange={setSiteId}>
                  <SelectTrigger className="w-full">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value={ALL_SITES}>{t.tariff.allSites}</SelectItem>
                    {(sites.data ?? []).map((s) => (
                      <SelectItem key={s.id} value={String(s.id)}>
                        {s.name}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </div>
              <div className="space-y-1.5">
                <Label htmlFor="tariff-currency">{t.tariff.currency}</Label>
                <Input id="tariff-currency" value={currency} onChange={(e) => setCurrency(e.target.value)} />
              </div>
              <div className="space-y-1.5">
                <Label htmlFor="tariff-tz" title={t.tariff.timezoneHint}>
                  {t.tariff.timezone}
                </Label>
                <Input id="tariff-tz" value={tz} onChange={(e) => setTz(e.target.value)} />
              </div>
              <div className="flex items-end">
                <Button
                  className="w-full"
                  disabled={!name.trim() || create.isPending}
                  onClick={() =>
                    create.mutate({
                      name: name.trim(),
                      siteId: siteId === ALL_SITES ? null : Number(siteId),
                      currency: currency.trim() || "EUR",
                      timezone: tz.trim() || "UTC",
                    })
                  }
                >
                  {create.isPending ? <Loader2 className="mr-1 h-4 w-4 animate-spin" /> : <Plus className="mr-1 h-4 w-4" />}
                  {t.common.add}
                </Button>
              </div>
            </div>
          )}

          {rows.length === 0 && <p className="text-sm text-muted-foreground">{t.tariff.empty}</p>}

          {rows.map((tr) => (
            <div key={tr.id} className="space-y-2 rounded-md border border-border p-3">
              <div className="flex flex-wrap items-center gap-2">
                <span className="font-medium">{tr.name}</span>
                <span className="text-xs text-muted-foreground">
                  {tr.siteName ?? t.tariff.allSites} · {tr.currency} · {tr.timezone}
                  {tr.lastPriceAt && ` · ${t.tariff.lastPrice} ${fmtTime(tr.lastPriceAt)}`}
                </span>
                <span className="flex-1" />
                {canConfigure && (
                  <>
                    <Button size="sm" variant="outline" onClick={() => toggle(tr.id, "period")}>
                      <Plus className="mr-1 h-3 w-3" />
                      {t.tariff.addPeriod}
                    </Button>
                    <Button size="sm" variant="outline" onClick={() => toggle(tr.id, "prices")}>
                      <Upload className="mr-1 h-3 w-3" />
                      {t.tariff.importPrices}
                    </Button>
                    <ConfirmButton
                      title={t.tariff.removeTitle}
                      description={t.tariff.removeHint}
                      onConfirm={() => remove.mutate({ id: tr.id })}
                    />
                  </>
                )}
              </div>

              {open?.tariffId === tr.id && open.form === "prices" && canConfigure && (
                <PriceImport
                  tariff={tr}
                  onDone={() => {
                    setOpen(null);
                    invalidate();
                  }}
                />
              )}
              {open?.tariffId === tr.id && open.form === "period" && canConfigure && (
                <div className="space-y-2 rounded-md border border-border bg-muted/40 p-3">
                  <WeekdayPicker mask={pDays} onChange={setPDays} />
                  <div className="grid gap-2 sm:grid-cols-3 lg:grid-cols-6">
                    <Input placeholder={t.tariff.label} aria-label={t.tariff.label} value={pLabel} onChange={(e) => setPLabel(e.target.value)} />
                    <Input type="time" aria-label={t.tariff.from} value={pFrom} onChange={(e) => setPFrom(e.target.value)} />
                    <Input type="time" aria-label={t.tariff.to} value={pTo} onChange={(e) => setPTo(e.target.value)} />
                    <Input
                      inputMode="decimal"
                      placeholder={t.tariff.importPrice}
                      aria-label={t.tariff.importPrice}
                      value={pImport}
                      onChange={(e) => setPImport(e.target.value)}
                    />
                    <Input
                      inputMode="decimal"
                      placeholder={t.tariff.exportUnpaid}
                      aria-label={t.tariff.exportPrice}
                      value={pExport}
                      onChange={(e) => setPExport(e.target.value)}
                    />
                    <Button
                      disabled={
                        pDays === 0 || !Number.isFinite(readNumber(pImport)) || (pExport.trim() !== "" && !Number.isFinite(readNumber(pExport))) || addPeriod.isPending
                      }
                      onClick={() =>
                        addPeriod.mutate({
                          tariffId: tr.id,
                          ...(pLabel.trim() ? { label: pLabel.trim() } : {}),
                          dayOfWeekMask: pDays,
                          startMin: hhmmToMin(pFrom),
                          endMin: hhmmToMin(pTo),
                          importPrice: readNumber(pImport),
                          // Blank means "export is not paid", which the
                          // optimiser treats differently from a price of zero.
                          exportPrice: pExport.trim() === "" ? null : readNumber(pExport),
                        })
                      }
                    >
                      {t.common.add}
                    </Button>
                  </div>
                  <p className="text-xs text-muted-foreground">{t.tariff.periodHint}</p>
                </div>
              )}

              {tr.periods.length === 0 ? (
                !tr.lastPriceAt && <p className="text-xs text-muted-foreground">{t.tariff.noPeriods}</p>
              ) : (
                <Table>
                  <TableHeader>
                    <TableRow>
                      <TableHead>{t.tariff.label}</TableHead>
                      <TableHead>{t.ems.days}</TableHead>
                      <TableHead>{t.tariff.from}</TableHead>
                      <TableHead>{t.tariff.to}</TableHead>
                      <TableHead>{t.tariff.importPrice}</TableHead>
                      <TableHead>{t.tariff.exportPrice}</TableHead>
                      {canConfigure && <TableHead className="text-right">{t.common.actions}</TableHead>}
                    </TableRow>
                  </TableHeader>
                  <TableBody>
                    {tr.periods.map((p) => (
                      <TableRow key={p.id}>
                        <TableCell className="text-sm">{p.label ?? "—"}</TableCell>
                        <TableCell className="text-xs text-muted-foreground">
                          <Weekdays mask={p.dayOfWeekMask} />
                        </TableCell>
                        <TableCell className="text-sm">{minToHhmm(p.startMin)}</TableCell>
                        <TableCell className="text-sm">{minToHhmm(p.endMin)}</TableCell>
                        <TableCell className="text-sm">{fmt(p.importPrice, 6)}</TableCell>
                        <TableCell className="text-sm text-muted-foreground">
                          {p.exportPrice === null ? t.tariff.exportUnpaid : fmt(p.exportPrice, 6)}
                        </TableCell>
                        {canConfigure && (
                          <TableCell className="text-right">
                            <ConfirmButton
                              title={`${t.common.delete}: ${p.label ?? minToHhmm(p.startMin)}`}
                              onConfirm={() => removePeriod.mutate({ id: p.id })}
                            />
                          </TableCell>
                        )}
                      </TableRow>
                    ))}
                  </TableBody>
                </Table>
              )}
            </div>
          ))}
        </CardContent>
      </Card>
  );
}
