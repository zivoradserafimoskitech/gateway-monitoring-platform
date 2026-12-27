// v8/D1: EMS automation panel — BESS charge/discharge schedule editor,
// peak-shaving config form, and the recent automatic command feed. Rendered on
// MeterDetail for BESS-type devices (or any device whose model is controllable —
// ControlPanel already covers the manual side). Follows ControlPanel patterns.
import { useState } from "react";
import { trpc } from "@/providers/trpc";
import { useAccess } from "@/hooks/use-access";
import { ConfirmButton } from "@/components/ConfirmButton";
import { useI18n } from "@/i18n";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { fmt, fmtTime } from "@/components/shared";
import { ALL_DAYS, WeekdayPicker, Weekdays } from "@/components/Weekdays";
import { hhmmToMin, minToHhmm } from "@/lib/time";
import { sourceOf } from "@contracts/ems";
import { Loader2, Plus, Trash2 } from "lucide-react";
import { SourceBadge } from "./parts";

type Mode = "charge" | "discharge" | "idle";

export function EmsPanel({ meterId, deviceType }: { meterId: number; deviceType: string }) {
  const { t } = useI18n();
  const { canConfigure } = useAccess();
  const utils = trpc.useUtils();

  const schedules = trpc.ems.schedules.list.useQuery({ meterId });
  const peakConfigs = trpc.ems.peakShaving.list.useQuery({ bessMeterId: meterId });
  const autoCommands = trpc.ems.autoCommands.useQuery({ meterId, limit: 10 }, { refetchInterval: 15000 });
  const metersList = trpc.meters.list.useQuery();

  const invalidate = () => {
    void utils.ems.schedules.list.invalidate({ meterId });
    void utils.ems.peakShaving.list.invalidate({ bessMeterId: meterId });
    void utils.ems.autoCommands.invalidate({ meterId });
  };
  const createSchedule = trpc.ems.schedules.create.useMutation({ onSettled: invalidate });
  const updateSchedule = trpc.ems.schedules.update.useMutation({ onSettled: invalidate });
  const removeSchedule = trpc.ems.schedules.remove.useMutation({ onSettled: invalidate });
  const createPeak = trpc.ems.peakShaving.create.useMutation({ onSettled: invalidate });
  const updatePeak = trpc.ems.peakShaving.update.useMutation({ onSettled: invalidate });
  const removePeak = trpc.ems.peakShaving.remove.useMutation({ onSettled: invalidate });

  const [showScheduleForm, setShowScheduleForm] = useState(false);
  const [sName, setSName] = useState("");
  const [sMask, setSMask] = useState(ALL_DAYS);
  const [sStart, setSStart] = useState("18:00");
  const [sEnd, setSEnd] = useState("22:00");
  const [sMode, setSMode] = useState<Mode>("discharge");
  const [sTargetKw, setSTargetKw] = useState("");
  const [sTargetSoc, setSTargetSoc] = useState("");
  const [sError, setSError] = useState<string | null>(null);

  const [showPeakForm, setShowPeakForm] = useState(false);
  const [pSource, setPSource] = useState("");
  const [pThreshold, setPThreshold] = useState("");
  const [pHysteresis, setPHysteresis] = useState("0");
  const [pMax, setPMax] = useState("");
  const [pMinSoc, setPMinSoc] = useState("");
  const [pSeesBattery, setPSeesBattery] = useState(true);
  const [pError, setPError] = useState<string | null>(null);

  if (deviceType !== "bess") return null;

  const inputCls = "h-8 rounded-md border border-border px-2 text-sm disabled:bg-muted/40";

  const submitSchedule = async () => {
    setSError(null);
    if (!sName.trim() || sMask === 0 || !sStart || !sEnd) {
      setSError(t.ems.invalidWindow);
      return;
    }
    try {
      await createSchedule.mutateAsync({
        meterId,
        name: sName.trim(),
        dayOfWeekMask: sMask,
        startMin: hhmmToMin(sStart),
        endMin: hhmmToMin(sEnd),
        mode: sMode,
        targetKw: sTargetKw === "" ? null : Number(sTargetKw),
        targetSoc: sTargetSoc === "" ? null : Number(sTargetSoc),
      });
      setShowScheduleForm(false);
      setSName("");
      setSTargetKw("");
      setSTargetSoc("");
    } catch (err) {
      setSError(err instanceof Error ? err.message : String(err));
    }
  };

  const submitPeak = async () => {
    setPError(null);
    const sourceMeterId = Number(pSource);
    const thresholdKw = Number(pThreshold);
    const maxDischargeKw = Number(pMax);
    if (!sourceMeterId || !Number.isFinite(thresholdKw) || !Number.isFinite(maxDischargeKw) || maxDischargeKw <= 0) {
      setPError(t.ems.invalidWindow);
      return;
    }
    try {
      await createPeak.mutateAsync({
        sourceMeterId,
        bessMeterId: meterId,
        thresholdKw,
        hysteresisKw: Number(pHysteresis) || 0,
        maxDischargeKw,
        minSoc: pMinSoc === "" ? null : Number(pMinSoc),
        sourceIncludesBess: pSeesBattery,
      });
      setShowPeakForm(false);
      setPSource("");
      setPThreshold("");
      setPMax("");
      setPMinSoc("");
    } catch (err) {
      setPError(err instanceof Error ? err.message : String(err));
    }
  };

  const nameOf = (id: number) => (metersList.data ?? []).find((m) => m.id === id)?.name ?? `#${id}`;

  return (
    <Card>
      <CardHeader>
        <CardTitle>{t.ems.title}</CardTitle>
      </CardHeader>
      <CardContent className="space-y-6">
        {/* ── Schedules ── */}
        <div>
          <div className="mb-2 flex items-center justify-between">
            <h3 className="text-xs font-medium uppercase tracking-wide text-muted-foreground">{t.ems.schedules}</h3>
            {canConfigure && (
              <Button size="sm" variant="outline" onClick={() => setShowScheduleForm((v) => !v)}>
                <Plus className="h-3 w-3" /> {t.ems.addSchedule}
              </Button>
            )}
          </div>
          {(schedules.data ?? []).length === 0 && <p className="text-xs text-muted-foreground">{t.ems.noSchedules}</p>}
          <div className="space-y-1">
            {(schedules.data ?? []).map((s) => (
              <div key={s.id} className="flex flex-wrap items-center gap-2 rounded-md border border-border p-2 text-sm">
                <span className="min-w-28 font-medium">{s.name}</span>
                <span className="text-xs text-muted-foreground">
                  <Weekdays mask={s.dayOfWeekMask} /> · {minToHhmm(s.startMin)}–{minToHhmm(s.endMin)}
                </span>
                <span className="rounded bg-muted px-1.5 py-0.5 text-xs">{t.ems.modes[s.mode]}</span>
                {s.targetKw != null && <span className="text-xs text-muted-foreground">{s.targetKw} kW</span>}
                {s.targetSoc != null && <span className="text-xs text-muted-foreground">SOC {s.targetSoc}%</span>}
                <span className="flex-1" />
                {canConfigure && (
                  <>
                    <Button
                      size="sm"
                      variant="outline"
                      disabled={updateSchedule.isPending}
                      onClick={() => void updateSchedule.mutateAsync({ id: s.id, patch: { enabled: !s.enabled } })}
                    >
                      {s.enabled ? t.ems.enabled : t.ems.disabled}
                    </Button>
                    <ConfirmButton
                      title={`${t.common.delete}: ${s.name}`}
                      onConfirm={() => void removeSchedule.mutateAsync({ id: s.id })}
                    >
                      <Button size="sm" variant="outline" disabled={removeSchedule.isPending}>
                        <Trash2 className="h-3 w-3" />
                      </Button>
                    </ConfirmButton>
                  </>
                )}
              </div>
            ))}
          </div>
          {showScheduleForm && canConfigure && (
            <div className="mt-2 space-y-2 rounded-md border border-border bg-muted/40 p-3">
              <div className="flex flex-wrap items-center gap-2">
                <input className={`${inputCls} w-40`} placeholder={t.ems.name} value={sName} onChange={(e) => setSName(e.target.value)} />
                <select className={inputCls} value={sMode} onChange={(e) => setSMode(e.target.value as Mode)}>
                  {(["charge", "discharge", "idle"] as Mode[]).map((m) => (
                    <option key={m} value={m}>{t.ems.modes[m]}</option>
                  ))}
                </select>
                <input type="time" className={inputCls} value={sStart} onChange={(e) => setSStart(e.target.value)} />
                <span className="text-xs text-muted-foreground">–</span>
                <input type="time" className={inputCls} value={sEnd} onChange={(e) => setSEnd(e.target.value)} />
                <input type="number" className={`${inputCls} w-28`} placeholder={`${t.ems.targetKw} (${t.ems.optional})`} value={sTargetKw} onChange={(e) => setSTargetKw(e.target.value)} />
                <input type="number" className={`${inputCls} w-28`} placeholder={`${t.ems.targetSoc} (${t.ems.optional})`} value={sTargetSoc} onChange={(e) => setSTargetSoc(e.target.value)} />
              </div>
              <div className="flex flex-wrap items-center gap-1">
                <WeekdayPicker mask={sMask} onChange={setSMask} />
                <span className="flex-1" />
                <Button size="sm" disabled={createSchedule.isPending} onClick={() => void submitSchedule()}>
                  {createSchedule.isPending ? <Loader2 className="h-3 w-3 animate-spin" /> : <Plus className="h-3 w-3" />}
                  {t.common.add}
                </Button>
              </div>
              {sError && <p className="rounded-md bg-red-50 p-2 text-sm text-red-700">{sError}</p>}
            </div>
          )}
        </div>

        {/* ── Peak shaving ── */}
        <div>
          <div className="mb-2 flex items-center justify-between">
            <h3 className="text-xs font-medium uppercase tracking-wide text-muted-foreground">{t.ems.peakShaving}</h3>
            {canConfigure && (
              <Button size="sm" variant="outline" onClick={() => setShowPeakForm((v) => !v)}>
                <Plus className="h-3 w-3" /> {t.ems.addConfig}
              </Button>
            )}
          </div>
          {(peakConfigs.data ?? []).length === 0 && <p className="text-xs text-muted-foreground">{t.ems.noConfigs}</p>}
          <div className="space-y-1">
            {(peakConfigs.data ?? []).map((c) => (
              <div key={c.id} className="flex flex-wrap items-center gap-2 rounded-md border border-border p-2 text-sm">
                <span className="text-xs text-muted-foreground">
                  <span className="font-medium text-foreground">{nameOf(c.sourceMeterId)}</span> · {t.ems.thresholdKw} {fmt(c.thresholdKw)} ·{" "}
                  {t.ems.hysteresisKw} {fmt(c.hysteresisKw)} · {t.ems.maxDischargeKw} {fmt(c.maxDischargeKw)}
                  {c.minSoc !== null && ` · ${t.tariff.minSoc} ${fmt(c.minSoc)}`}
                  {!c.sourceIncludesBess && ` · ${t.ems.loadOnly}`}
                </span>
                <span className="flex-1" />
                {canConfigure && (
                  <>
                    <Button
                      size="sm"
                      variant="outline"
                      disabled={updatePeak.isPending}
                      onClick={() => void updatePeak.mutateAsync({ id: c.id, patch: { enabled: !c.enabled } })}
                    >
                      {c.enabled ? t.ems.enabled : t.ems.disabled}
                    </Button>
                    <ConfirmButton
                      title={`${t.common.delete} #${c.id}`}
                      onConfirm={() => void removePeak.mutateAsync({ id: c.id })}
                    >
                      <Button size="sm" variant="outline" disabled={removePeak.isPending}>
                        <Trash2 className="h-3 w-3" />
                      </Button>
                    </ConfirmButton>
                  </>
                )}
              </div>
            ))}
          </div>
          {showPeakForm && canConfigure && (
            <div className="mt-2 space-y-2 rounded-md border border-border bg-muted/40 p-3">
              <div className="flex flex-wrap items-center gap-2">
                <select className={`${inputCls} w-56`} value={pSource} onChange={(e) => setPSource(e.target.value)}>
                  <option value="">{t.ems.sourceMeter}</option>
                  {(metersList.data ?? [])
                    .filter((m) => m.id !== meterId)
                    .map((m) => (
                      <option key={m.id} value={m.id}>{m.name} (#{m.id})</option>
                    ))}
                </select>
                <input type="number" className={`${inputCls} w-28`} placeholder={t.ems.thresholdKw} value={pThreshold} onChange={(e) => setPThreshold(e.target.value)} />
                <input type="number" className={`${inputCls} w-28`} placeholder={t.ems.hysteresisKw} value={pHysteresis} onChange={(e) => setPHysteresis(e.target.value)} />
                <input type="number" className={`${inputCls} w-32`} placeholder={t.ems.maxDischargeKw} value={pMax} onChange={(e) => setPMax(e.target.value)} />
                <input type="number" min={0} max={100} className={`${inputCls} w-36`} placeholder={`${t.tariff.minSoc} (${t.ems.optional})`} value={pMinSoc} onChange={(e) => setPMinSoc(e.target.value)} />
                <Button size="sm" disabled={createPeak.isPending} onClick={() => void submitPeak()}>
                  {createPeak.isPending ? <Loader2 className="h-3 w-3 animate-spin" /> : <Plus className="h-3 w-3" />}
                  {t.common.add}
                </Button>
              </div>
              <label className="flex items-center gap-2 text-sm">
                <input type="checkbox" checked={pSeesBattery} onChange={(e) => setPSeesBattery(e.target.checked)} />
                {t.ems.sourceSeesBattery}
              </label>
              <p className="text-xs text-muted-foreground">{t.ems.sourceSeesBatteryHint}</p>
              {pError && <p className="rounded-md bg-red-50 p-2 text-sm text-red-700">{pError}</p>}
            </div>
          )}
        </div>

        {/* ── Auto commands feed ── */}
        {(autoCommands.data ?? []).length > 0 && (
          <div>
            <h3 className="mb-1 text-xs font-medium uppercase tracking-wide text-muted-foreground">{t.ems.autoCommands}</h3>
            <div className="space-y-1 text-sm">
              {(autoCommands.data ?? []).map((c) => (
                <div key={c.id} className="flex items-center justify-between border-b border-border py-1">
                  <span className="font-mono text-xs">
                    {c.controlKey}
                    {c.controlValue !== null && c.controlValue !== undefined ? ` = ${c.controlValue}` : ""}
                    <span className="ml-2 font-sans">
                      <SourceBadge source={sourceOf(c.origin)} />
                    </span>
                  </span>
                  <span
                    className={`rounded px-1.5 py-0.5 text-xs font-medium ${
                      c.status === "ok" ? "bg-emerald-100 text-emerald-700" : c.status === "sent" ? "bg-sky-100 text-sky-700" : "bg-red-100 text-red-700"
                    }`}
                  >
                    {c.status}
                  </span>
                  <span className="text-xs text-muted-foreground">{fmtTime(c.createdAt)}</span>
                </div>
              ))}
            </div>
          </div>
        )}
        {!canConfigure && <p className="text-xs text-muted-foreground">{t.ems.readonlyRole}</p>}
      </CardContent>
    </Card>
  );
}
