// §9.12: signing in through the organisation's own identity provider (OpenID
// Connect).
//
// Two things on this screen are deliberate. A provider is created switched
// off: a half-configured button on the sign-in screen fails in front of a
// customer. And the caveat is printed, not hidden in a commit message: this is
// the one feature here that no test can take all the way to the provider.
import { useState } from "react";
import { KeyRound, Loader2, Pencil, Plus } from "lucide-react";
import { toast } from "sonner";
import type { Role } from "@contracts/roles";
import { trpc, type Outputs } from "@/providers/trpc";
import { useAccess } from "@/hooks/use-access";
import { useI18n } from "@/i18n";
import { ConfirmButton } from "@/components/ConfirmButton";
import { CopyButton } from "@/components/CopyButton";
import { RoleSelect } from "@/components/RoleSelect";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Checkbox } from "@/components/ui/checkbox";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Switch } from "@/components/ui/switch";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";

type Provider = Outputs["sso"]["list"][number];
const domainsOf = (p: Provider): string[] => (Array.isArray(p.allowedDomains) ? (p.allowedDomains as string[]) : []);

const EMPTY = {
  name: "",
  issuer: "",
  clientId: "",
  clientSecret: "",
  authorizationEndpoint: "",
  tokenEndpoint: "",
  jwksUri: "",
  scopes: "openid email profile",
  domains: "",
  autoProvision: false,
  defaultRole: "viewer" as Role,
};
type Draft = typeof EMPTY & { id?: number; enabled?: boolean };

const draftOf = (p: Provider): Draft => ({
  id: p.id,
  enabled: p.enabled,
  name: p.name,
  issuer: p.issuer,
  clientId: p.clientId,
  clientSecret: "",
  authorizationEndpoint: p.authorizationEndpoint,
  tokenEndpoint: p.tokenEndpoint,
  jwksUri: p.jwksUri,
  scopes: p.scopes,
  domains: domainsOf(p).join(", "),
  autoProvision: p.autoProvision,
  defaultRole: p.defaultRole,
});

const inputOf = ({ domains, clientSecret, enabled, ...d }: Draft) => ({
  ...d,
  ...(clientSecret ? { clientSecret } : {}),
  allowedDomains: domains
    .split(/[\s,]+/)
    .map((x) => x.trim())
    .filter(Boolean),
  enabled: enabled ?? false,
});

export function SsoProvidersCard() {
  const { t } = useI18n();
  const { isAdmin, wholePlatform } = useAccess();
  const utils = trpc.useUtils();
  const providers = trpc.sso.list.useQuery(undefined, { enabled: isAdmin });
  const [draft, setDraft] = useState<Draft | null>(null);
  const save = trpc.sso.save.useMutation({
    onSuccess: () => {
      void utils.sso.list.invalidate();
      toast.success(t.sso.saved);
    },
    onError: (e) => toast.error(e.message),
  });
  const remove = trpc.sso.remove.useMutation({
    onSuccess: () => {
      void utils.sso.list.invalidate();
      toast.success(t.sso.removed);
    },
    onError: (e) => toast.error(e.message),
  });

  if (!isAdmin) return null;
  const rows = providers.data ?? [];
  const redirectUri = `${window.location.origin}/api/auth/oidc/callback`;

  return (
    <Card>
      <CardHeader>
        <CardTitle className="flex items-center gap-2">
          <KeyRound className="h-4 w-4" /> {t.sso.title}
        </CardTitle>
        <CardDescription>{t.sso.hint}</CardDescription>
      </CardHeader>
      <CardContent className="space-y-4">
        <Table>
          <TableHeader>
            <TableRow>
              <TableHead>{t.sso.name}</TableHead>
              <TableHead>{t.sso.issuer}</TableHead>
              <TableHead>{t.sso.allowedDomains}</TableHead>
              <TableHead>{t.sso.defaultRole}</TableHead>
              <TableHead>{t.sso.enabled}</TableHead>
              <TableHead />
            </TableRow>
          </TableHeader>
          <TableBody>
            {rows.map((p) => (
              <TableRow key={p.id}>
                <TableCell className="font-medium">
                  {p.name}
                  {wholePlatform ? (
                    <div className="text-xs font-normal text-muted-foreground">{p.orgName ?? t.orgs.all}</div>
                  ) : null}
                </TableCell>
                <TableCell className="max-w-64 truncate font-mono text-xs" title={p.issuer}>
                  {p.issuer}
                </TableCell>
                <TableCell className="text-xs text-muted-foreground">
                  {domainsOf(p).join(", ") || "—"}
                  {p.autoProvision ? ` · ${t.sso.autoProvision}` : ""}
                </TableCell>
                <TableCell className="text-sm">{t.roles[p.defaultRole]}</TableCell>
                <TableCell>
                  <Switch
                    checked={p.enabled}
                    disabled={save.isPending}
                    aria-label={`${t.sso.enabled}: ${p.name}`}
                    onCheckedChange={(enabled) => save.mutate(inputOf({ ...draftOf(p), enabled }))}
                  />
                </TableCell>
                <TableCell className="space-x-1 text-right whitespace-nowrap">
                  <Button size="sm" variant="ghost" aria-label={`${t.common.edit}: ${p.name}`} onClick={() => setDraft(draftOf(p))}>
                    <Pencil className="h-4 w-4" />
                  </Button>
                  <ConfirmButton title={t.sso.removeTitle} description={t.sso.removeHint} onConfirm={() => remove.mutate({ id: p.id })} />
                </TableCell>
              </TableRow>
            ))}
            {rows.length === 0 ? (
              <TableRow>
                <TableCell colSpan={6} className="text-sm text-muted-foreground">
                  {t.sso.empty}
                </TableCell>
              </TableRow>
            ) : null}
          </TableBody>
        </Table>

        {draft === null ? (
          <Button size="sm" variant="outline" onClick={() => setDraft(EMPTY)}>
            <Plus className="h-4 w-4" /> {t.sso.add}
          </Button>
        ) : (
          <form
            className="space-y-4 rounded-md border p-4"
            onSubmit={(e) => {
              e.preventDefault();
              save.mutate(inputOf(draft), { onSuccess: () => setDraft(null) });
            }}
          >
            <p className="rounded-md border border-amber-300 bg-amber-50 p-2 text-sm text-amber-800 dark:border-amber-900 dark:bg-amber-950 dark:text-amber-200">
              {t.sso.caveat}
            </p>
            <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
              {t.sso.redirectUri}: <code className="rounded bg-muted px-1.5 py-0.5 font-mono">{redirectUri}</code>
              <CopyButton text={redirectUri} />
            </div>
            <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
              {(
                [
                  ["name", t.sso.name, "text"],
                  ["issuer", t.sso.issuer, "url"],
                  ["clientId", t.sso.clientId, "text"],
                  ["clientSecret", t.sso.clientSecret, "password"],
                  ["authorizationEndpoint", t.sso.authEndpoint, "url"],
                  ["tokenEndpoint", t.sso.tokenEndpoint, "url"],
                  ["jwksUri", t.sso.jwksUri, "url"],
                  ["domains", t.sso.allowedDomains, "text"],
                ] as const
              ).map(([key, label, type]) => (
                <div key={key} className="space-y-1.5">
                  <Label htmlFor={`sso-${key}`}>{label}</Label>
                  <Input
                    id={`sso-${key}`}
                    type={type}
                    autoComplete="off"
                    required={key !== "clientSecret" && (key !== "domains" || !wholePlatform)}
                    placeholder={key === "clientSecret" && draft.id ? t.sso.clientSecretKeep : undefined}
                    value={draft[key]}
                    onChange={(e) => setDraft({ ...draft, [key]: e.target.value })}
                  />
                  {key === "domains" ? <p className="text-xs text-muted-foreground">{t.sso.allowedDomainsHint}</p> : null}
                </div>
              ))}
              <div className="space-y-1.5">
                <Label htmlFor="sso-role">{t.sso.defaultRole}</Label>
                <RoleSelect id="sso-role" className="w-full" value={draft.defaultRole} onChange={(defaultRole) => setDraft({ ...draft, defaultRole })} />
                <p className="text-xs text-muted-foreground">{t.sso.defaultRoleHint}</p>
              </div>
            </div>
            <label className="flex items-center gap-2 text-sm">
              <Checkbox checked={draft.autoProvision} onCheckedChange={(v) => setDraft({ ...draft, autoProvision: v === true })} />
              {t.sso.autoProvision}
            </label>
            <div className="flex gap-2">
              <Button type="submit" size="sm" disabled={save.isPending}>
                {save.isPending ? <Loader2 className="h-4 w-4 animate-spin" /> : null}
                {t.sso.save}
              </Button>
              <Button type="button" size="sm" variant="ghost" onClick={() => setDraft(null)}>
                {t.common.cancel}
              </Button>
            </div>
          </form>
        )}
      </CardContent>
    </Card>
  );
}
