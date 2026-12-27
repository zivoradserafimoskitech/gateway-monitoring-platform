// Turning the second factor on: the password, the app on the phone, a code
// from it, and the backup codes, which are shown this once.
import { useState, type FormEvent } from "react";
import { Loader2 } from "lucide-react";
import { toast } from "sonner";
import { trpc } from "@/providers/trpc";
import { useI18n } from "@/i18n";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { CopyButton } from "@/components/CopyButton";
import { CodeInput } from "./CodeInput";

export function MfaSetup({ onDone, onCancel }: { onDone: () => void; onCancel?: () => void }) {
  const { t } = useI18n();
  const [password, setPassword] = useState("");
  const [code, setCode] = useState("");
  const begin = trpc.auth.mfaSetupBegin.useMutation({ onError: (e) => toast.error(e.message) });
  const confirm = trpc.auth.mfaSetupConfirm.useMutation({
    onSuccess: () => toast.success(t.mfa.enabledToast),
    onError: (e) => {
      toast.error(e.message);
      setCode("");
    },
  });
  const cancel = onCancel ? (
    <Button type="button" size="sm" variant="ghost" onClick={onCancel}>
      {t.common.cancel}
    </Button>
  ) : null;

  if (confirm.data) return <BackupCodes codes={confirm.data.backupCodes} onDone={onDone} />;

  if (!begin.data) {
    return (
      <form
        className="space-y-3"
        onSubmit={(e: FormEvent) => {
          e.preventDefault();
          begin.mutate({ password });
        }}
      >
        <div className="space-y-1.5">
          <Label htmlFor="mfa-password">{t.mfa.passwordLabel}</Label>
          <Input id="mfa-password" type="password" autoComplete="current-password" className="max-w-72" value={password} onChange={(e) => setPassword(e.target.value)} />
        </div>
        <div className="flex gap-2">
          <Button type="submit" size="sm" disabled={!password || begin.isPending}>
            {begin.isPending ? <Loader2 className="h-3 w-3 animate-spin" /> : null}
            {t.mfa.next}
          </Button>
          {cancel}
        </div>
      </form>
    );
  }

  const { secret, qrDataUrl } = begin.data;
  const send = (value: string) => {
    if (!confirm.isPending) confirm.mutate({ code: value });
  };
  return (
    <form
      className="space-y-3"
      onSubmit={(e) => {
        e.preventDefault();
        if (code.length === 6) send(code);
      }}
    >
      <p className="text-sm text-muted-foreground">{t.mfa.setupScan}</p>
      <img src={qrDataUrl} alt={t.mfa.qrAlt} className="h-44 w-44 rounded border bg-white" />
      <div className="space-y-1">
        <p className="text-xs text-muted-foreground">{t.mfa.manualSecret}</p>
        <div className="flex items-center gap-2">
          <code className="rounded bg-muted px-2 py-1 font-mono text-xs break-all">{secret}</code>
          <CopyButton text={secret} />
        </div>
      </div>
      <div className="space-y-1">
        <p className="text-xs text-muted-foreground">{t.mfa.codeLabel}</p>
        <CodeInput value={code} onChange={setCode} onComplete={send} />
      </div>
      <div className="flex gap-2">
        <Button type="submit" size="sm" disabled={code.length !== 6 || confirm.isPending}>
          {confirm.isPending ? <Loader2 className="h-3 w-3 animate-spin" /> : null}
          {t.mfa.confirmEnable}
        </Button>
        {cancel}
      </div>
    </form>
  );
}

export function BackupCodes({ codes, onDone }: { codes: string[]; onDone: () => void }) {
  const { t } = useI18n();
  return (
    <div className="space-y-3 rounded-md border border-amber-300 bg-amber-50 p-3 dark:border-amber-900 dark:bg-amber-950">
      <p className="text-xs font-medium text-amber-800 dark:text-amber-200">{t.mfa.backupHint}</p>
      <div className="grid grid-cols-2 gap-1.5">
        {codes.map((c) => (
          <code key={c} className="rounded bg-card px-2 py-1 text-center font-mono text-xs">
            {c}
          </code>
        ))}
      </div>
      <div className="flex gap-2">
        <CopyButton text={codes.join("\n")} label={t.mfa.copy} />
        <Button size="sm" onClick={onDone}>
          {t.mfa.savedDone}
        </Button>
      </div>
    </div>
  );
}
