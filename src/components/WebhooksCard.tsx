// Other systems that are told about alarms and commands. Apart from the
// channels, which are for people: here every message is signed, so that the
// receiver can tell that it is from us, and there are events about commands.
import { useState } from "react";
import { KeyRound, Pencil, Plus, Webhook } from "lucide-react";
import { toast } from "sonner";
import { WEBHOOK_EVENTS, type WebhookEvent } from "@contracts/webhook-events";
import { trpc, type Outputs } from "@/providers/trpc";
import { useAccess } from "@/hooks/use-access";
import { useOwner } from "@/hooks/use-owner";
import { useI18n } from "@/i18n";
import { inLanguageOfPage } from "@/i18n/server-messages";
import { ConfirmButton } from "@/components/ConfirmButton";
import { FormDialog } from "@/components/FormDialog";
import { OwnerBadge, OwnerField } from "@/components/Owner";
import { ShownOnce } from "@/components/ShownOnce";
import { fmtTime } from "@/components/shared";
import { Button } from "@/components/ui/button";
import { Card, CardAction, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Checkbox } from "@/components/ui/checkbox";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Switch } from "@/components/ui/switch";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";

type Subscription = Outputs["webhooks"]["list"][number];
interface Secret {
  name: string;
  secret: string;
}

function SubscriptionDialog({ subscription, onClose, onMade }: { subscription?: Subscription; onClose: () => void; onMade: (made: Secret) => void }) {
  const { t } = useI18n();
  const w = t.webhooks;
  const utils = trpc.useUtils();
  const owner = useOwner({ everybody: true });
  const [name, setName] = useState(subscription?.name ?? "");
  const [url, setUrl] = useState(subscription?.url ?? "");
  const [events, setEvents] = useState<WebhookEvent[]>(subscription ? subscription.events : ["alarm.raised", "alarm.resolved"]);

  const changed = () => void utils.webhooks.list.invalidate();
  const create = trpc.webhooks.create.useMutation({
    onSuccess: ({ secret }, { name }) => {
      changed();
      onMade({ name, secret });
    },
  });
  const update = trpc.webhooks.update.useMutation({
    onSuccess: () => {
      changed();
      toast.success(t.common.saved);
      onClose();
    },
  });
  const fields = { name: name.trim(), url: url.trim(), events };
  return (
    <FormDialog
      title={subscription ? `${t.common.edit}: ${subscription.name}` : w.add}
      action={subscription ? t.common.save : t.common.add}
      ready={fields.name !== "" && fields.url !== "" && events.length > 0 && (subscription !== undefined || owner.known)}
      pending={create.isPending || update.isPending}
      onClose={onClose}
      onConfirm={() => (subscription ? update.mutate({ id: subscription.id, ...fields }) : create.mutate({ ...fields, orgId: owner.owner }))}
    >
      <div className="space-y-1.5">
        <Label htmlFor="webhook-name">{t.common.name}</Label>
        <Input id="webhook-name" value={name} maxLength={255} onChange={(e) => setName(e.target.value)} />
      </div>
      {subscription ? null : <OwnerField id="webhook-owner" choice={owner} />}
      <div className="space-y-1.5">
        <Label htmlFor="webhook-url">{t.common.address}</Label>
        <Input id="webhook-url" inputMode="url" value={url} maxLength={1000} placeholder="https://…" onChange={(e) => setUrl(e.target.value)} />
      </div>
      <div className="space-y-2">
        <Label>{w.events}</Label>
        {WEBHOOK_EVENTS.map((e) => (
          <label key={e} className="flex items-start gap-2 text-sm">
            <Checkbox
              className="mt-0.5"
              checked={events.includes(e)}
              onCheckedChange={(on) => setEvents((now) => (on === true ? [...now, e] : now.filter((x) => x !== e)))}
            />
            <span>
              {w.eventNames[e]} <code className="text-xs text-muted-foreground">{e}</code>
            </span>
          </label>
        ))}
        {events.length === 0 ? <p className="text-xs text-red-600">{w.eventsRequired}</p> : null}
      </div>
    </FormDialog>
  );
}

export function WebhooksCard() {
  const { t } = useI18n();
  const w = t.webhooks;
  const { isAdmin } = useAccess();
  const utils = trpc.useUtils();
  const subscriptions = trpc.webhooks.list.useQuery(undefined, { enabled: isAdmin, refetchInterval: 15_000 });
  const changed = { onSettled: () => void utils.webhooks.invalidate() };
  const update = trpc.webhooks.update.useMutation(changed);
  const remove = trpc.webhooks.remove.useMutation(changed);
  const [open, setOpen] = useState<Subscription | "new" | null>(null);
  const [made, setMade] = useState<Secret | null>(null);
  const rotate = trpc.webhooks.rotateSecret.useMutation();
  if (!isAdmin) return null;
  return (
    <Card>
      <CardHeader>
        <CardTitle className="flex items-center gap-2">
          <Webhook className="h-4 w-4" /> {w.title}
        </CardTitle>
        <CardDescription>{w.hint}</CardDescription>
        <CardAction>
          <Button size="sm" onClick={() => setOpen("new")}>
            <Plus className="h-4 w-4" /> {t.common.add}
          </Button>
        </CardAction>
      </CardHeader>
      <CardContent>
        <Table>
          <TableHeader>
            <TableRow>
              <TableHead>{t.common.name}</TableHead>
              <TableHead>{w.events}</TableHead>
              <TableHead>{w.lastSuccess}</TableHead>
              <TableHead>{t.common.enabled}</TableHead>
              <TableHead />
            </TableRow>
          </TableHeader>
          <TableBody>
            {(subscriptions.data ?? []).map((s) => (
              <TableRow key={s.id} className={s.enabled ? undefined : "text-muted-foreground"}>
                <TableCell className="font-medium">
                  {s.name}
                  <OwnerBadge of={s} />
                  <span className="block max-w-72 truncate font-mono text-xs font-normal text-muted-foreground" title={s.url}>
                    {s.url}
                  </span>
                </TableCell>
                <TableCell className="min-w-40 text-sm whitespace-normal">{s.events.map((e) => w.eventNames[e]).join(", ")}</TableCell>
                <TableCell className="max-w-72 text-xs whitespace-normal">
                  {s.lastSuccessAt ? fmtTime(s.lastSuccessAt) : t.common.never}
                  {/* Counted and shown, and nothing more: one that switched
                      itself off would be missed weeks later. */}
                  {s.consecutiveFailures > 0 ? (
                    <span className="block break-words text-red-600">
                      {w.failing.replace("{n}", String(s.consecutiveFailures))} {s.lastError ? inLanguageOfPage(s.lastError) : ""}
                    </span>
                  ) : null}
                </TableCell>
                <TableCell>
                  <Switch
                    checked={s.enabled}
                    disabled={update.isPending && update.variables.id === s.id}
                    aria-label={`${t.common.enabled}: ${s.name}`}
                    onCheckedChange={(enabled) => update.mutate({ id: s.id, enabled })}
                  />
                </TableCell>
                <TableCell className="text-right whitespace-nowrap">
                  <Button size="sm" variant="ghost" aria-label={`${t.common.edit}: ${s.name}`} onClick={() => setOpen(s)}>
                    <Pencil className="h-4 w-4" />
                  </Button>
                  <ConfirmButton
                    title={`${w.rotate}: ${s.name}`}
                    description={w.rotateHint}
                    confirmLabel={w.rotate}
                    onConfirm={() => rotate.mutate({ id: s.id }, { onSuccess: ({ secret }) => setMade({ name: s.name, secret }) })}
                  >
                    <Button size="sm" variant="ghost" title={w.rotate} aria-label={`${w.rotate}: ${s.name}`} disabled={rotate.isPending}>
                      <KeyRound className="h-4 w-4" />
                    </Button>
                  </ConfirmButton>
                  <ConfirmButton title={`${t.common.delete}: ${s.name}`} description={w.removeHint} onConfirm={() => remove.mutate({ id: s.id })} />
                </TableCell>
              </TableRow>
            ))}
            {subscriptions.data?.length === 0 ? (
              <TableRow>
                <TableCell colSpan={5} className="text-sm text-muted-foreground">
                  {w.empty}
                </TableCell>
              </TableRow>
            ) : null}
          </TableBody>
        </Table>
      </CardContent>
      {open ? (
        <SubscriptionDialog
          subscription={open === "new" ? undefined : open}
          onClose={() => setOpen(null)}
          onMade={(secret) => {
            setOpen(null);
            setMade(secret);
          }}
        />
      ) : null}
      {made ? <ShownOnce title={`${w.secretOf}: ${made.name}`} hint={w.signatureHint} secret={made.secret} onClose={() => setMade(null)} /> : null}
    </Card>
  );
}
