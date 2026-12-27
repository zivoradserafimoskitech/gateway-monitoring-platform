// Keys with which other programs come in through the REST interface.
import { useState } from "react";
import { KeyRound, Plus } from "lucide-react";
import { rightsOf, scopesFor, type KeyRight } from "@contracts/api-scopes";
import { trpc, type Outputs } from "@/providers/trpc";
import { useAccess } from "@/hooks/use-access";
import { useNow } from "@/hooks/use-now";
import { useOwner } from "@/hooks/use-owner";
import { useI18n } from "@/i18n";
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
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";

type Key = Outputs["apiKeys"]["list"][number];
/** Every key can read. */
const EXTRA = ["history", "plans"] as const satisfies KeyRight[];

function KeyDialog({ onClose, onMade }: { onClose: () => void; onMade: (key: { name: string; key: string }) => void }) {
  const { t } = useI18n();
  const k = t.apiKeys;
  const utils = trpc.useUtils();
  const owner = useOwner({ everybody: false });
  const [name, setName] = useState("");
  const [until, setUntil] = useState("");
  const [extra, setExtra] = useState<KeyRight[]>([]);
  const create = trpc.apiKeys.create.useMutation({
    onSuccess: (made) => {
      void utils.apiKeys.list.invalidate();
      onMade(made);
    },
  });
  return (
    <FormDialog
      title={k.add}
      action={t.common.add}
      ready={name.trim() !== "" && owner.known}
      pending={create.isPending}
      onClose={onClose}
      onConfirm={() =>
        create.mutate({
          name: name.trim(),
          orgId: owner.owner ?? undefined,
          // To the end of that day, where the person is.
          expiresAt: until ? new Date(`${until}T23:59:59`).toISOString() : undefined,
          scopes: scopesFor(["read", ...extra]),
        })
      }
    >
      <div className="space-y-1.5">
        <Label htmlFor="key-name">{t.common.name}</Label>
        <Input id="key-name" value={name} maxLength={255} placeholder={k.namePlaceholder} onChange={(e) => setName(e.target.value)} />
      </div>
      <OwnerField id="key-owner" choice={owner} />
      <div className="space-y-2">
        <Label>{k.mayTitle}</Label>
        <p className="text-sm">{k.may.read}</p>
        {EXTRA.map((r) => (
          <label key={r} className="flex items-start gap-2 text-sm">
            <Checkbox
              className="mt-0.5"
              checked={extra.includes(r)}
              onCheckedChange={(on) => setExtra((now) => (on === true ? [...now, r] : now.filter((x) => x !== r)))}
            />
            {k.may[r]}
          </label>
        ))}
      </div>
      <div className="space-y-1.5">
        <Label htmlFor="key-until">{k.expires}</Label>
        <Input id="key-until" type="date" value={until} onChange={(e) => setUntil(e.target.value)} />
        <p className="text-xs text-muted-foreground">{k.expiresHint}</p>
      </div>
    </FormDialog>
  );
}

export function ApiKeysCard() {
  const { t } = useI18n();
  const k = t.apiKeys;
  const { isAdmin } = useAccess();
  const now = useNow();
  const utils = trpc.useUtils();
  const keys = trpc.apiKeys.list.useQuery(undefined, { enabled: isAdmin });
  const revoke = trpc.apiKeys.revoke.useMutation({ onSettled: () => void utils.apiKeys.list.invalidate() });
  const [adding, setAdding] = useState(false);
  const [made, setMade] = useState<{ name: string; key: string } | null>(null);
  if (!isAdmin) return null;

  const stateOf = (key: Key) => (key.revokedAt ? "revoked" : key.expiresAt && key.expiresAt.getTime() <= now ? "expired" : "active");
  return (
    <Card>
      <CardHeader>
        <CardTitle className="flex items-center gap-2">
          <KeyRound className="h-4 w-4" /> {k.title}
        </CardTitle>
        <CardDescription>{k.hint}</CardDescription>
        <CardAction>
          <Button size="sm" onClick={() => setAdding(true)}>
            <Plus className="h-4 w-4" /> {t.common.add}
          </Button>
        </CardAction>
      </CardHeader>
      <CardContent>
        <Table>
          <TableHeader>
            <TableRow>
              <TableHead>{t.common.name}</TableHead>
              <TableHead>{k.mayTitle}</TableHead>
              <TableHead>{k.lastUsed}</TableHead>
              <TableHead>{k.expires}</TableHead>
              <TableHead>{t.common.status}</TableHead>
              <TableHead />
            </TableRow>
          </TableHeader>
          <TableBody>
            {(keys.data ?? []).map((key) => {
              const state = stateOf(key);
              return (
                <TableRow key={key.id} className={state === "active" ? undefined : "text-muted-foreground"}>
                  <TableCell className="font-medium">
                    {key.name}
                    <OwnerBadge of={key} />
                    <span className="block font-mono text-xs font-normal text-muted-foreground">{key.prefix}…</span>
                  </TableCell>
                  <TableCell className="min-w-40 text-sm whitespace-normal">
                    {rightsOf(key)
                      .map((r) => k.rights[r])
                      .join(", ") || "—"}
                  </TableCell>
                  <TableCell className="text-xs whitespace-nowrap">{key.lastUsedAt ? fmtTime(key.lastUsedAt) : t.common.never}</TableCell>
                  <TableCell className="text-xs whitespace-nowrap">{key.expiresAt ? fmtTime(key.expiresAt) : k.noExpiry}</TableCell>
                  <TableCell className="text-sm">{k.states[state]}</TableCell>
                  <TableCell className="text-right">
                    {key.revokedAt ? null : (
                      <ConfirmButton title={`${k.revoke}: ${key.name}`} description={k.revokeHint} confirmLabel={k.revoke} onConfirm={() => revoke.mutate({ id: key.id })}>
                        <Button size="sm" variant="outline" disabled={revoke.isPending}>
                          {k.revoke}
                        </Button>
                      </ConfirmButton>
                    )}
                  </TableCell>
                </TableRow>
              );
            })}
            {keys.data?.length === 0 ? (
              <TableRow>
                <TableCell colSpan={6} className="text-sm text-muted-foreground">
                  {k.none}
                </TableCell>
              </TableRow>
            ) : null}
          </TableBody>
        </Table>
      </CardContent>
      {adding ? (
        <KeyDialog
          onClose={() => setAdding(false)}
          onMade={(key) => {
            setAdding(false);
            setMade(key);
          }}
        />
      ) : null}
      {made ? <ShownOnce title={`${k.one}: ${made.name}`} secret={made.key} onClose={() => setMade(null)} /> : null}
    </Card>
  );
}
