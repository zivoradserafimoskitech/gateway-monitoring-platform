// Who is on duty when. The page works it out with the same function as the
// server (contracts/oncall.ts), so what it says is what happens.
import { useState } from "react";
import { Plus } from "lucide-react";
import { toast } from "sonner";
import { shiftCovers, whoIsTold } from "@contracts/oncall";
import { isTimeZone } from "@contracts/tz";
import { trpc } from "@/providers/trpc";
import { useAccess } from "@/hooks/use-access";
import { useNow } from "@/hooks/use-now";
import { useI18n } from "@/i18n";
import { browserTimezone, hhmmToMin, minToHhmm } from "@/lib/time";
import { ConfirmButton } from "@/components/ConfirmButton";
import { FormDialog } from "@/components/FormDialog";
import { OwnerBadge } from "@/components/Owner";
import { ALL_DAYS, WeekdayPicker, Weekdays } from "@/components/Weekdays";
import { Button } from "@/components/ui/button";
import { Card, CardAction, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Checkbox } from "@/components/ui/checkbox";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Switch } from "@/components/ui/switch";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";

function ShiftDialog({ onClose }: { onClose: () => void }) {
  const { t } = useI18n();
  const n = t.notif;
  const utils = trpc.useUtils();
  const channels = trpc.notifications.channels.useQuery();
  const [channelId, setChannelId] = useState("");
  const [days, setDays] = useState(ALL_DAYS);
  const [allDay, setAllDay] = useState(false);
  const [from, setFrom] = useState("08:00");
  const [to, setTo] = useState("16:00");
  const [zone, setZone] = useState(browserTimezone);
  const create = trpc.notifications.createShift.useMutation({
    onSuccess: () => {
      void utils.notifications.onCall.invalidate();
      toast.success(t.common.saved);
      onClose();
    },
  });
  // From and to the same would mean the whole day, which is what the box says.
  const hoursOk = allDay || (from !== "" && to !== "" && from !== to);
  return (
    <FormDialog
      title={n.addShift}
      hint={n.shiftHint}
      action={t.common.add}
      ready={channelId !== "" && days !== 0 && hoursOk && isTimeZone(zone)}
      pending={create.isPending}
      onClose={onClose}
      onConfirm={() =>
        create.mutate({
          channelId: Number(channelId),
          dayOfWeekMask: days,
          startMin: allDay ? 0 : hhmmToMin(from),
          endMin: allDay ? 0 : hhmmToMin(to),
          timezone: zone,
        })
      }
    >
      <div className="space-y-1.5">
        <Label htmlFor="shift-channel">{n.channel}</Label>
        <Select value={channelId} onValueChange={setChannelId}>
          <SelectTrigger id="shift-channel" className="w-full">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            {(channels.data ?? [])
              .filter((c) => c.mayChange)
              .map((c) => (
                <SelectItem key={c.id} value={String(c.id)}>
                  {c.name}
                </SelectItem>
              ))}
          </SelectContent>
        </Select>
      </div>
      <div className="space-y-1.5">
        <Label>{t.ems.days}</Label>
        <WeekdayPicker mask={days} onChange={setDays} />
        {days === 0 ? <p className="text-xs text-red-600">{n.daysMissing}</p> : null}
      </div>
      <label className="flex items-center gap-2 text-sm">
        <Checkbox checked={allDay} onCheckedChange={(on) => setAllDay(on === true)} />
        {n.allDay}
      </label>
      {allDay ? null : (
        <div className="grid grid-cols-2 gap-3">
          <div className="space-y-1.5">
            <Label htmlFor="shift-from">{n.from}</Label>
            <Input id="shift-from" type="time" value={from} onChange={(e) => setFrom(e.target.value)} />
          </div>
          <div className="space-y-1.5">
            <Label htmlFor="shift-to">{n.until}</Label>
            <Input id="shift-to" type="time" value={to} aria-invalid={!hoursOk} onChange={(e) => setTo(e.target.value)} />
          </div>
        </div>
      )}
      <div className="space-y-1.5">
        <Label htmlFor="shift-zone">{n.zone}</Label>
        <Input id="shift-zone" value={zone} aria-invalid={!isTimeZone(zone)} onChange={(e) => setZone(e.target.value)} />
      </div>
    </FormDialog>
  );
}

export function RotaCard() {
  const { t } = useI18n();
  const n = t.notif;
  const utils = trpc.useUtils();
  const { canConfigure, wholePlatform } = useAccess();
  const now = new Date(useNow());
  const shifts = trpc.notifications.onCall.useQuery();
  const channels = trpc.notifications.channels.useQuery();
  const changed = { onSettled: () => void utils.notifications.onCall.invalidate() };
  const toggle = trpc.notifications.toggleShift.useMutation(changed);
  const remove = trpc.notifications.removeShift.useMutation(changed);
  const [adding, setAdding] = useState(false);

  // The channels for when nobody reacts have a rota of their own.
  const live = (channels.data ?? []).filter((c) => c.enabled);
  const uncovered = [false, true].flatMap((late) => whoIsTold(live.filter((c) => c.escalation === late), shifts.data ?? [], now).gaps);
  const whose = [...new Set(uncovered)].map((owner) => (owner === null ? t.common.everybody : live.find((c) => c.orgId === owner)?.orgName));
  return (
    <Card>
      <CardHeader>
        <CardTitle>{n.rotaTitle}</CardTitle>
        <CardDescription>{n.rotaHint}</CardDescription>
        {canConfigure ? (
          <CardAction>
            <Button size="sm" onClick={() => setAdding(true)}>
              <Plus className="h-4 w-4" /> {t.common.add}
            </Button>
          </CardAction>
        ) : null}
      </CardHeader>
      <CardContent className="space-y-4">
        {whose.length > 0 ? (
          <p className="rounded-md border border-amber-300 bg-amber-50 p-2 text-sm text-amber-800 dark:border-amber-900 dark:bg-amber-950 dark:text-amber-200">
            {n.rotaGap}
            {wholePlatform ? ` (${whose.join(", ")})` : ""}
          </p>
        ) : null}
        <Table>
          <TableHeader>
            <TableRow>
              <TableHead>{n.channel}</TableHead>
              <TableHead>{t.ems.days}</TableHead>
              <TableHead>{n.hours}</TableHead>
              <TableHead>{t.common.enabled}</TableHead>
              {canConfigure ? <TableHead /> : null}
            </TableRow>
          </TableHeader>
          <TableBody>
            {(shifts.data ?? []).map((s) => (
              <TableRow key={s.id}>
                <TableCell>
                  {s.channelName ?? "—"}
                  <OwnerBadge of={s} />
                  {shiftCovers(s, now) ? (
                    <span className="ml-2 rounded-full bg-emerald-100 px-2 py-0.5 text-xs whitespace-nowrap text-emerald-700 dark:bg-emerald-950 dark:text-emerald-300">
                      {n.onDuty}
                    </span>
                  ) : null}
                </TableCell>
                <TableCell className="text-sm">
                  <Weekdays mask={s.dayOfWeekMask} />
                </TableCell>
                <TableCell className="text-sm whitespace-nowrap">
                  {s.startMin === s.endMin ? n.allDay : `${minToHhmm(s.startMin)}–${minToHhmm(s.endMin)}`}
                  <span className="block text-xs text-muted-foreground">{s.timezone}</span>
                </TableCell>
                <TableCell>
                  <Switch
                    checked={s.enabled}
                    disabled={!canConfigure || !s.mayChange || toggle.isPending}
                    aria-label={`${t.common.enabled}: ${s.channelName ?? ""}`}
                    onCheckedChange={(enabled) => toggle.mutate({ id: s.id, enabled })}
                  />
                </TableCell>
                {canConfigure ? (
                  <TableCell className="text-right">
                    {s.mayChange ? <ConfirmButton title={n.removeShift} description={n.removeShiftHint} onConfirm={() => remove.mutate({ id: s.id })} /> : null}
                  </TableCell>
                ) : null}
              </TableRow>
            ))}
            {shifts.data?.length === 0 ? (
              <TableRow>
                <TableCell colSpan={5} className="text-sm text-muted-foreground">
                  {n.rotaNone}
                </TableCell>
              </TableRow>
            ) : null}
          </TableBody>
        </Table>
      </CardContent>
      {adding ? <ShiftDialog onClose={() => setAdding(false)} /> : null}
    </Card>
  );
}
