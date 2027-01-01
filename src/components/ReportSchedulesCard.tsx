// Reports that come by mail by themselves. An engineer sets them up, an operator
// may send one now.
import { useState } from "react";
import { Loader2, Pencil, Play, Plus } from "lucide-react";
import { toast } from "sonner";
import { trpc, type Outputs } from "@/providers/trpc";
import { useAccess } from "@/hooks/use-access";
import { useI18n, type Lang } from "@/i18n";
import { inLanguageOfPage } from "@/i18n/server-messages";
import { ConfirmButton } from "@/components/ConfirmButton";
import { FormDialog } from "@/components/FormDialog";
import { TimezoneInput } from "@/components/TimezoneInput";
import { EmptyRow, fmtTime } from "@/components/shared";
import { Button } from "@/components/ui/button";
import { Card, CardAction, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { browserTimezone } from "@/lib/time";
import { isTimeZone } from "@contracts/tz";

type Schedule = Outputs["reports"]["schedules"]["list"][number];

const ALL = "all";
const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const LANGUAGE_NAME: Record<Lang, string> = { en: "English", mk: "Македонски" };
const hourText = (hour: number) => `${String(hour).padStart(2, "0")}:00`;
const recipientsOf = (s: Schedule): string[] => (Array.isArray(s.recipients) ? (s.recipients as string[]) : []);

function ScheduleDialog({ schedule, onClose }: { schedule?: Schedule; onClose: () => void }) {
  const { t, lang } = useI18n();
  const s = t.reportSched;
  const utils = trpc.useUtils();
  const sites = trpc.sites.list.useQuery();
  const [name, setName] = useState(schedule?.name ?? "");
  const [siteId, setSiteId] = useState(schedule?.siteId ? String(schedule.siteId) : ALL);
  const [frequency, setFrequency] = useState<Schedule["frequency"]>(schedule?.frequency ?? "daily");
  const [hour, setHour] = useState(String(schedule?.hourLocal ?? 7));
  const [timezone, setTimezone] = useState(schedule?.timezone ?? browserTimezone());
  const [format, setFormat] = useState<Schedule["format"]>(schedule?.format ?? "pdf");
  const [language, setLanguage] = useState<Lang>(schedule?.language ?? lang);
  const [recipients, setRecipients] = useState(schedule ? recipientsOf(schedule).join(", ") : "");

  const addresses = recipients.split(/[\s,;]+/).filter(Boolean);
  const wrong = addresses.filter((a) => !EMAIL.test(a));
  const saved = () => {
    void utils.reports.schedules.list.invalidate();
    toast.success(t.common.saved);
    onClose();
  };
  const create = trpc.reports.schedules.create.useMutation({ onSuccess: saved });
  const update = trpc.reports.schedules.update.useMutation({ onSuccess: saved });
  const fields = {
    name: name.trim(),
    siteId: siteId === ALL ? null : Number(siteId),
    frequency,
    hourLocal: Number(hour),
    timezone,
    format,
    language,
    recipients: addresses,
  };

  const choice = <T extends string>(id: string, label: string, value: T, set: (v: T) => void, options: ReadonlyArray<readonly [T, string]>) => (
    <div className="space-y-1.5">
      <Label htmlFor={id}>{label}</Label>
      <Select value={value} onValueChange={(v) => set(v as T)}>
        <SelectTrigger id={id} className="w-full">
          <SelectValue />
        </SelectTrigger>
        <SelectContent className="max-h-72">
          {options.map(([v, text]) => (
            <SelectItem key={v} value={v}>
              {text}
            </SelectItem>
          ))}
        </SelectContent>
      </Select>
    </div>
  );

  return (
    <FormDialog
      title={schedule ? `${t.common.edit}: ${schedule.name}` : s.add}
      hint={s.hint}
      action={schedule ? t.common.save : t.common.add}
      ready={fields.name !== "" && addresses.length > 0 && wrong.length === 0 && (siteId !== ALL || isTimeZone(timezone))}
      pending={create.isPending || update.isPending}
      onClose={onClose}
      onConfirm={() => (schedule ? update.mutate({ id: schedule.id, patch: fields }) : create.mutate(fields))}
    >
      <div className="space-y-1.5">
        <Label htmlFor="schedule-name">{t.common.name}</Label>
        <Input id="schedule-name" value={name} maxLength={255} onChange={(e) => setName(e.target.value)} />
      </div>
      {choice("schedule-site", t.reports.about, siteId, setSiteId, [[ALL, t.reports.allSites], ...(sites.data ?? []).map((x) => [String(x.id), x.name] as const)])}
      <div className="grid gap-3 sm:grid-cols-2">
        {choice("schedule-frequency", s.frequency, frequency, setFrequency, [
          ["daily", s.daily],
          ["weekly", s.weekly],
          ["monthly", s.monthly],
        ])}
        {choice("schedule-hour", s.hour, hour, setHour, Array.from({ length: 24 }, (_, h) => [String(h), hourText(h)] as const))}
        {choice("schedule-format", s.format, format, setFormat, [
          ["pdf", "PDF"],
          ["xlsx", "Excel"],
        ])}
        {choice("schedule-language", s.language, language, setLanguage, Object.entries(LANGUAGE_NAME) as Array<[Lang, string]>)}
      </div>
      {siteId === ALL && (
        <div className="space-y-1.5">
          <Label htmlFor="schedule-zone">{t.settings.timezone}</Label>
          <TimezoneInput id="schedule-zone" value={timezone} onChange={setTimezone} />
        </div>
      )}
      <div className="space-y-1.5">
        <Label htmlFor="schedule-recipients">{s.recipients}</Label>
        <Input id="schedule-recipients" value={recipients} aria-invalid={wrong.length > 0} placeholder={s.recipientsHint} onChange={(e) => setRecipients(e.target.value)} />
        {wrong.length > 0 && <p className="text-xs text-red-600">{`${s.wrongAddress}: ${wrong.join(", ")}`}</p>}
      </div>
    </FormDialog>
  );
}

export function ReportSchedulesCard() {
  const { t } = useI18n();
  const s = t.reportSched;
  const { canConfigure, canOperate } = useAccess();
  const utils = trpc.useUtils();
  const schedules = trpc.reports.schedules.list.useQuery();
  const sites = trpc.sites.list.useQuery();
  const [open, setOpen] = useState<"new" | Schedule | null>(null);

  const onSuccess = () => void utils.reports.schedules.list.invalidate();
  const update = trpc.reports.schedules.update.useMutation({ onSuccess });
  const remove = trpc.reports.schedules.remove.useMutation({ onSuccess });
  const runNow = trpc.reports.schedules.runNow.useMutation({
    onSuccess: ({ file, recipients, transport }) =>
      transport === "log" ? toast.warning(s.onlyLogged) : toast.success(s.sent.replace("{file}", file).replace("{n}", String(recipients))),
  });
  const siteName = (id: number | null) => (id === null ? t.reports.allSites : (sites.data?.find((x) => x.id === id)?.name ?? "—"));

  return (
    <Card>
      <CardHeader>
        <CardTitle>{s.title}</CardTitle>
        <CardDescription>{s.hint}</CardDescription>
        {canConfigure && (
          <CardAction>
            <Button size="sm" className="gap-1.5" onClick={() => setOpen("new")}>
              <Plus className="h-4 w-4" /> {t.common.add}
            </Button>
          </CardAction>
        )}
      </CardHeader>
      <CardContent>
        <Table>
          <TableHeader>
            <TableRow>
              <TableHead>{t.common.name}</TableHead>
              <TableHead>{t.reports.about}</TableHead>
              <TableHead>{s.when}</TableHead>
              <TableHead>{s.recipients}</TableHead>
              <TableHead>{s.last}</TableHead>
              <TableHead>{t.common.status}</TableHead>
              {canOperate && <TableHead />}
            </TableRow>
          </TableHeader>
          <TableBody>
            {(schedules.data ?? []).map((row) => (
              <TableRow key={row.id} className={row.enabled ? "" : "text-muted-foreground"}>
                <TableCell>
                  {row.name}
                  <span className="block text-xs text-muted-foreground">
                    {row.format === "pdf" ? "PDF" : "Excel"} · {LANGUAGE_NAME[row.language]}
                  </span>
                </TableCell>
                <TableCell>{siteName(row.siteId)}</TableCell>
                <TableCell>
                  {s[row.frequency]}
                  <span className="block text-xs text-muted-foreground">{hourText(row.hourLocal)}</span>
                </TableCell>
                <TableCell className="max-w-56 whitespace-normal break-words text-xs">{recipientsOf(row).join(", ")}</TableCell>
                <TableCell className="max-w-64 whitespace-normal text-xs">
                  {row.lastRunAt ? fmtTime(row.lastRunAt) : t.common.never}
                  {row.lastError && <span className="block text-red-700 dark:text-red-400">{inLanguageOfPage(row.lastError)}</span>}
                </TableCell>
                <TableCell>
                  {canConfigure ? (
                    <Button size="sm" variant="ghost" disabled={update.isPending} onClick={() => update.mutate({ id: row.id, patch: { enabled: !row.enabled } })}>
                      {row.enabled ? t.common.enabled : t.common.disabled}
                    </Button>
                  ) : row.enabled ? (
                    t.common.enabled
                  ) : (
                    t.common.disabled
                  )}
                </TableCell>
                {canOperate && (
                  <TableCell className="text-right whitespace-nowrap">
                    <Button size="sm" variant="ghost" title={s.runNow} aria-label={`${s.runNow}: ${row.name}`} disabled={runNow.isPending} onClick={() => runNow.mutate({ id: row.id })}>
                      {runNow.isPending && runNow.variables.id === row.id ? <Loader2 className="h-4 w-4 animate-spin" /> : <Play className="h-4 w-4 text-emerald-600" />}
                    </Button>
                    {canConfigure && (
                      <>
                        <Button size="sm" variant="ghost" aria-label={`${t.common.edit}: ${row.name}`} onClick={() => setOpen(row)}>
                          <Pencil className="h-4 w-4 text-muted-foreground" />
                        </Button>
                        <ConfirmButton title={`${t.common.delete}: ${row.name}`} pending={remove.isPending && remove.variables.id === row.id} onConfirm={() => remove.mutate({ id: row.id })} />
                      </>
                    )}
                  </TableCell>
                )}
              </TableRow>
            ))}
            {schedules.data?.length === 0 && <EmptyRow columns={7}>{s.empty}</EmptyRow>}
          </TableBody>
        </Table>
      </CardContent>
      {open && <ScheduleDialog schedule={open === "new" ? undefined : open} onClose={() => setOpen(null)} />}
    </Card>
  );
}
