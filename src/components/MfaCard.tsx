// audit #23: the second factor of one's own account.
import { useState } from "react";
import { Loader2, ShieldCheck, ShieldOff } from "lucide-react";
import { toast } from "sonner";
import { trpc } from "@/providers/trpc";
import { useAccess } from "@/hooks/use-access";
import { useI18n } from "@/i18n";
import { CodeInput } from "@/components/account/CodeInput";
import { BackupCodes, MfaSetup } from "@/components/account/MfaSetup";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";

export function MfaCard() {
  const { t } = useI18n();
  const { user } = useAccess();
  const utils = trpc.useUtils();
  const status = trpc.auth.mfaStatus.useQuery(undefined, { enabled: user !== null });
  const [doing, setDoing] = useState<"setup" | "disable" | "regen" | null>(null);
  const done = () => {
    setDoing(null);
    void utils.auth.mfaStatus.invalidate();
  };
  // Without a password there is nothing to add a second step to.
  if (!user?.hasPassword || !status.data) return null;
  const { enabled, backupCodesLeft, serverConfigured, required } = status.data;

  return (
    <Card>
      <CardHeader>
        <CardTitle className="flex flex-wrap items-center gap-2">
          <ShieldCheck className="h-4 w-4" /> {t.mfa.title}
          <Badge variant={enabled ? "default" : "secondary"}>{enabled ? t.mfa.statusEnabled : t.mfa.statusDisabled}</Badge>
          {enabled ? (
            <span className="text-xs font-normal text-muted-foreground">
              {t.mfa.backupLeft}: {backupCodesLeft}
            </span>
          ) : null}
        </CardTitle>
      </CardHeader>
      <CardContent className="space-y-4">
        {!serverConfigured ? <p className="text-xs text-amber-700 dark:text-amber-400">{t.mfa.serverNotConfigured}</p> : null}
        {required ? <p className="text-xs text-muted-foreground">{t.mfa.requiredHint}</p> : null}
        {doing === null ? (
          <div className="flex flex-wrap gap-2">
            {enabled ? (
              <>
                <Button size="sm" variant="outline" onClick={() => setDoing("regen")}>
                  {t.mfa.regen}
                </Button>
                <Button size="sm" variant="destructive" onClick={() => setDoing("disable")}>
                  <ShieldOff className="h-3 w-3" /> {t.mfa.disable}
                </Button>
              </>
            ) : (
              <Button size="sm" disabled={!serverConfigured} onClick={() => setDoing("setup")}>
                <ShieldCheck className="h-3 w-3" /> {t.mfa.enable}
              </Button>
            )}
          </div>
        ) : null}
        {doing === "setup" ? <MfaSetup onDone={done} onCancel={done} /> : null}
        {doing === "regen" ? <NewBackupCodes onDone={done} /> : null}
        {doing === "disable" ? <TurnOff onDone={done} /> : null}
      </CardContent>
    </Card>
  );
}

function NewBackupCodes({ onDone }: { onDone: () => void }) {
  const { t } = useI18n();
  const [code, setCode] = useState("");
  const regen = trpc.auth.mfaRegenerateBackup.useMutation({
    onSuccess: () => toast.success(t.mfa.regenDone),
    onError: (e) => toast.error(e.message),
  });
  if (regen.data) return <BackupCodes codes={regen.data.backupCodes} onDone={onDone} />;
  return (
    <form
      className="space-y-3"
      onSubmit={(e) => {
        e.preventDefault();
        if (code.length === 6) regen.mutate({ code });
      }}
    >
      <p className="text-sm text-muted-foreground">{t.mfa.regenHint}</p>
      <CodeInput autoFocus value={code} onChange={setCode} />
      <div className="flex gap-2">
        <Button type="submit" size="sm" disabled={code.length !== 6 || regen.isPending}>
          {regen.isPending ? <Loader2 className="h-3 w-3 animate-spin" /> : null}
          {t.mfa.regen}
        </Button>
        <Button type="button" size="sm" variant="ghost" onClick={onDone}>
          {t.common.cancel}
        </Button>
      </div>
    </form>
  );
}

function TurnOff({ onDone }: { onDone: () => void }) {
  const { t } = useI18n();
  const [password, setPassword] = useState("");
  const [code, setCode] = useState("");
  const utils = trpc.useUtils();
  const disable = trpc.auth.mfaDisable.useMutation({
    onSuccess: () => {
      toast.success(t.mfa.disabledToast);
      void utils.auth.me.invalidate(); // where it is required, it has to be set up again
      onDone();
    },
    onError: (e) => toast.error(e.message),
  });
  return (
    <form
      className="space-y-3"
      onSubmit={(e) => {
        e.preventDefault();
        if (password && code.length === 6) disable.mutate({ password, code });
      }}
    >
      <p className="text-sm text-muted-foreground">{t.mfa.disableHint}</p>
      <div className="space-y-1">
        <Label htmlFor="mfa-off-password">{t.mfa.passwordLabel}</Label>
        <Input id="mfa-off-password" type="password" autoComplete="current-password" className="max-w-72" value={password} onChange={(e) => setPassword(e.target.value)} />
      </div>
      <CodeInput value={code} onChange={setCode} />
      <div className="flex gap-2">
        <Button type="submit" size="sm" variant="destructive" disabled={!password || code.length !== 6 || disable.isPending}>
          {disable.isPending ? <Loader2 className="h-3 w-3 animate-spin" /> : null}
          {t.mfa.disable}
        </Button>
        <Button type="button" size="sm" variant="ghost" onClick={onDone}>
          {t.common.cancel}
        </Button>
      </div>
    </form>
  );
}
