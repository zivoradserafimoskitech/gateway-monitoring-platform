// Where people are told about alarms. An address goes in and is shown only in
// part: whoever has the token of a bot can write as the bot.
import { useState } from "react";
import { Bell, Loader2, Pencil, Plus, Send } from "lucide-react";
import { toast } from "sonner";
import { trpc, type Outputs } from "@/providers/trpc";
import { useAccess } from "@/hooks/use-access";
import { useOwner } from "@/hooks/use-owner";
import { useI18n } from "@/i18n";
import { inLanguageOfPage } from "@/i18n/server-messages";
import { ConfirmButton } from "@/components/ConfirmButton";
import { FormDialog } from "@/components/FormDialog";
import { OwnerBadge, OwnerField } from "@/components/Owner";
import { fmtTime } from "@/components/shared";
import { Button } from "@/components/ui/button";
import { Card, CardAction, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Switch } from "@/components/ui/switch";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";

type Channel = Outputs["notifications"]["channels"][number];
type Type = Channel["type"];
type Language = Channel["language"];
const TYPES: Type[] = ["email", "telegram", "webhook"];
const LANGUAGES: Record<Language, string> = { en: "English", mk: "Македонски" };

function ChannelDialog({ channel, onClose }: { channel?: Channel; onClose: () => void }) {
  const { t, lang } = useI18n();
  const n = t.notif;
  const utils = trpc.useUtils();
  const { escalateAfterMin } = trpc.notifications.settings.useQuery().data ?? {};
  const owner = useOwner({ everybody: true });
  const [name, setName] = useState(channel?.name ?? "");
  const [type, setType] = useState<Type>(channel?.type ?? "email");
  const [target, setTarget] = useState("");
  const [language, setLanguage] = useState<Language>(channel?.language ?? lang);
  const [when, setWhen] = useState(channel?.escalation ? "late" : "at-once");

  const saved = {
    onSuccess: () => {
      void utils.notifications.channels.invalidate();
      toast.success(t.common.saved);
      onClose();
    },
  };
  const create = trpc.notifications.createChannel.useMutation(saved);
  const update = trpc.notifications.updateChannel.useMutation(saved);
  const save = () => {
    const fields = { name: name.trim(), language, escalation: when === "late" };
    if (channel) update.mutate({ id: channel.id, ...fields, target: target.trim() || undefined });
    else create.mutate({ ...fields, type, target: target.trim(), orgId: owner.owner });
  };
  return (
    <FormDialog
      title={channel ? `${t.common.edit}: ${channel.name}` : n.addChannel}
      action={channel ? t.common.save : t.common.add}
      ready={name.trim() !== "" && (channel !== undefined || (target.trim() !== "" && owner.known))}
      pending={create.isPending || update.isPending}
      onClose={onClose}
      onConfirm={save}
    >
      <div className="space-y-1.5">
        <Label htmlFor="channel-name">{t.common.name}</Label>
        <Input id="channel-name" value={name} maxLength={255} onChange={(e) => setName(e.target.value)} />
      </div>
      {channel ? null : (
        <>
          <OwnerField id="channel-owner" choice={owner} />
          <div className="space-y-1.5">
            <Label htmlFor="channel-type">{t.common.type}</Label>
            <Select value={type} onValueChange={(v) => setType(v as Type)}>
              <SelectTrigger id="channel-type" className="w-full">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {TYPES.map((x) => (
                  <SelectItem key={x} value={x}>
                    {n.types[x]}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>
        </>
      )}
      <div className="space-y-1.5">
        <Label htmlFor="channel-target">{t.common.address}</Label>
        <Input
          id="channel-target"
          autoComplete="off"
          value={target}
          maxLength={1000}
          placeholder={channel?.target ?? n.addressExamples[type]}
          onChange={(e) => setTarget(e.target.value)}
        />
        <p className="text-xs text-muted-foreground">{channel ? n.addressKept : n.addressHints[type]}</p>
      </div>
      <div className="grid gap-3 sm:grid-cols-2">
        <div className="space-y-1.5">
          <Label htmlFor="channel-when">{n.whenTold}</Label>
          <Select value={when} onValueChange={setWhen}>
            <SelectTrigger id="channel-when" className="w-full">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="at-once">{n.atOnce}</SelectItem>
              <SelectItem value="late">{n.whenNobody}</SelectItem>
            </SelectContent>
          </Select>
        </div>
        <div className="space-y-1.5">
          <Label htmlFor="channel-language">{n.language}</Label>
          <Select value={language} onValueChange={(v) => setLanguage(v as Language)}>
            <SelectTrigger id="channel-language" className="w-full">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {Object.entries(LANGUAGES).map(([code, own]) => (
                <SelectItem key={code} value={code}>
                  {own}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </div>
      </div>
      {when === "late" && escalateAfterMin ? <p className="text-xs text-muted-foreground">{n.whenNobodyHint.replace("{n}", String(escalateAfterMin))}</p> : null}
    </FormDialog>
  );
}

function Last({ of }: { of: NonNullable<Channel["last"]> | null }) {
  const { t } = useI18n();
  if (!of) return <span className="text-xs text-muted-foreground">{t.notif.nothingYet}</span>;
  const ok = of.status === "sent";
  return (
    <div className="max-w-72 text-xs whitespace-normal">
      <span className={ok ? "text-emerald-700 dark:text-emerald-400" : "text-red-600"}>{ok ? t.notif.messageStates.sent : t.notif.messageStates.failed}</span>
      <span className="text-muted-foreground"> · {fmtTime(of.at)}</span>
      {!ok && of.error ? <span className="block break-words text-muted-foreground">{inLanguageOfPage(of.error)}</span> : null}
    </div>
  );
}

export function ChannelsCard() {
  const { t } = useI18n();
  const n = t.notif;
  const { canConfigure } = useAccess();
  const utils = trpc.useUtils();
  const channels = trpc.notifications.channels.useQuery();
  const [open, setOpen] = useState<Channel | "new" | null>(null);

  const changed = { onSettled: () => void utils.notifications.invalidate() };
  const update = trpc.notifications.updateChannel.useMutation(changed);
  const remove = trpc.notifications.removeChannel.useMutation(changed);
  const test = trpc.notifications.testChannel.useMutation({
    onSuccess: ({ sent, error }) => {
      if (sent) toast.success(n.testSent);
      else toast.error(`${n.testFailed} ${inLanguageOfPage(error)}`);
    },
  });
  return (
    <Card>
      <CardHeader>
        <CardTitle className="flex items-center gap-2">
          <Bell className="h-4 w-4" /> {n.title}
        </CardTitle>
        <CardDescription>{n.hint}</CardDescription>
        {canConfigure ? (
          <CardAction>
            <Button size="sm" onClick={() => setOpen("new")}>
              <Plus className="h-4 w-4" /> {t.common.add}
            </Button>
          </CardAction>
        ) : null}
      </CardHeader>
      <CardContent>
        <Table>
          <TableHeader>
            <TableRow>
              <TableHead>{t.common.name}</TableHead>
              <TableHead>{t.common.address}</TableHead>
              <TableHead>{n.whenTold}</TableHead>
              <TableHead>{n.lastMessage}</TableHead>
              <TableHead>{t.common.enabled}</TableHead>
              {canConfigure ? <TableHead /> : null}
            </TableRow>
          </TableHeader>
          <TableBody>
            {(channels.data ?? []).map((c) => (
              <TableRow key={c.id} className={c.enabled ? undefined : "text-muted-foreground"}>
                <TableCell className="font-medium">
                  {c.name}
                  <OwnerBadge of={c} />
                </TableCell>
                <TableCell className="text-sm">
                  {n.types[c.type]}
                  {c.target ? <span className="block font-mono text-xs text-muted-foreground">{c.target}</span> : null}
                </TableCell>
                <TableCell className="text-sm">{c.escalation ? n.whenNobody : n.atOnce}</TableCell>
                <TableCell>
                  <Last of={c.last} />
                </TableCell>
                <TableCell>
                  <Switch
                    checked={c.enabled}
                    disabled={!canConfigure || !c.mayChange || (update.isPending && update.variables.id === c.id)}
                    aria-label={`${t.common.enabled}: ${c.name}`}
                    onCheckedChange={(enabled) => update.mutate({ id: c.id, enabled })}
                  />
                </TableCell>
                {canConfigure ? (
                  <TableCell className="text-right whitespace-nowrap">
                    {c.mayChange ? (
                      <>
                        <Button size="sm" variant="ghost" title={n.test} aria-label={`${n.test}: ${c.name}`} disabled={test.isPending} onClick={() => test.mutate({ id: c.id })}>
                          {test.isPending && test.variables.id === c.id ? <Loader2 className="h-4 w-4 animate-spin" /> : <Send className="h-4 w-4" />}
                        </Button>
                        <Button size="sm" variant="ghost" aria-label={`${t.common.edit}: ${c.name}`} onClick={() => setOpen(c)}>
                          <Pencil className="h-4 w-4" />
                        </Button>
                        <ConfirmButton title={`${t.common.delete}: ${c.name}`} description={n.removeHint} onConfirm={() => remove.mutate({ id: c.id })} />
                      </>
                    ) : null}
                  </TableCell>
                ) : null}
              </TableRow>
            ))}
            {channels.data?.length === 0 ? (
              <TableRow>
                <TableCell colSpan={6} className="text-sm text-muted-foreground">
                  {n.none}
                </TableCell>
              </TableRow>
            ) : null}
          </TableBody>
        </Table>
      </CardContent>
      {open ? <ChannelDialog channel={open === "new" ? undefined : open} onClose={() => setOpen(null)} /> : null}
    </Card>
  );
}
