// Signing in: the password, then the code when a second factor is on, or the
// organisation's own sign-in, or a mail for a forgotten password.
import { useState, type FormEvent } from "react";
import { keepPreviousData } from "@tanstack/react-query";
import { Loader2 } from "lucide-react";
import { toast } from "sonner";
import { EMBEDDED, forgetEverything, setSessionToken, trpc } from "@/providers/trpc";
import { useI18n } from "@/i18n";
import { useDebounced } from "@/hooks/use-debounced";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { CodeInput } from "./CodeInput";

const BACKUP_CODE = /^[0-9a-f]{4}-[0-9a-f]{4}$/i;

/** `email`: only this account will do (it was invited). */
export function SignIn({ email: only }: { email?: string }) {
  const { t } = useI18n();
  const [typed, setTyped] = useState("");
  const email = only ?? typed.trim();
  const [password, setPassword] = useState("");
  const [step, setStep] = useState<"password" | "code" | "forgotten" | "mailed">("password");
  const [pendingToken, setPendingToken] = useState("");

  const domain = useDebounced(/@([^@\s]+\.[^@\s]{2,})$/.exec(email)?.[1], 400);
  const options = trpc.auth.signInOptions.useQuery({ domain }, { staleTime: 60_000, placeholderData: keepPreviousData });

  const signedIn = (token: string | null) => {
    setSessionToken(token);
    void forgetEverything();
  };
  const login = trpc.auth.login.useMutation({
    onSuccess: (r) => {
      if (!r.mfaRequired) return signedIn(r.token);
      setPendingToken(r.pendingToken);
      setStep("code");
    },
    onError: (e) => toast.error(e.message),
  });
  const forgotten = trpc.auth.requestPasswordReset.useMutation({
    onSuccess: () => setStep("mailed"),
    onError: (e) => toast.error(e.message),
  });

  if (step === "code") {
    return <SecondStep pendingToken={pendingToken} onSignedIn={signedIn} onBack={() => setStep("password")} />;
  }
  if (step === "mailed") {
    return (
      <div className="space-y-4">
        <p className="text-sm">{t.auth.resetMailed.replace("{email}", email)}</p>
        <Button variant="outline" className="w-full" onClick={() => setStep("password")}>
          {t.auth.backToSignIn}
        </Button>
      </div>
    );
  }

  const reset = step === "forgotten";
  const submit = (e: FormEvent) => {
    e.preventDefault();
    if (reset) forgotten.mutate({ email });
    else login.mutate({ email, password, embedded: EMBEDDED });
  };
  const busy = login.isPending || forgotten.isPending;

  return (
    <div className="space-y-6">
      <form className="space-y-4" onSubmit={submit}>
        {reset ? <p className="text-sm text-muted-foreground">{t.auth.resetHint}</p> : null}
        <div className="space-y-1.5">
          <Label htmlFor="sign-in-email">{t.auth.email}</Label>
          <Input
            id="sign-in-email"
            type="email"
            autoComplete="username"
            required
            readOnly={only !== undefined}
            value={only ?? typed}
            onChange={(e) => setTyped(e.target.value)}
          />
        </div>
        {!reset && (
          <div className="space-y-1.5">
            <div className="flex items-center justify-between">
              <Label htmlFor="sign-in-password">{t.auth.password}</Label>
              {options.data?.passwordReset ? (
                <button type="button" className="text-xs text-amber-600 hover:underline" onClick={() => setStep("forgotten")}>
                  {t.auth.forgotten}
                </button>
              ) : null}
            </div>
            <Input
              id="sign-in-password"
              type="password"
              autoComplete="current-password"
              required
              value={password}
              onChange={(e) => setPassword(e.target.value)}
            />
          </div>
        )}
        <Button type="submit" className="w-full" disabled={!email || (!reset && !password) || busy}>
          {busy ? <Loader2 className="mr-1 h-4 w-4 animate-spin" /> : null}
          {reset ? t.auth.sendLink : t.auth.signIn}
        </Button>
        {reset ? (
          <Button type="button" variant="ghost" className="w-full" onClick={() => setStep("password")}>
            {t.auth.backToSignIn}
          </Button>
        ) : null}
      </form>
      {/* Below the password, not instead of it: a misconfigured provider must
          not lock everybody out of a system that runs a plant. */}
      {!reset && options.data && options.data.providers.length > 0 ? (
        <div className="space-y-2">
          <p className="text-center text-xs text-muted-foreground">{t.auth.ssoOr}</p>
          {options.data.providers.map((p) => (
            // A link, not a fetch: the provider sends the browser back.
            <Button key={p.id} variant="outline" className="w-full" asChild>
              <a href={`/api/auth/oidc/${p.id}/start`}>{t.auth.ssoWith.replace("{name}", p.name)}</a>
            </Button>
          ))}
        </div>
      ) : null}
    </div>
  );
}

function SecondStep({ pendingToken, onSignedIn, onBack }: { pendingToken: string; onSignedIn: (token: string | null) => void; onBack: () => void }) {
  const { t } = useI18n();
  const [backup, setBackup] = useState(false);
  const [code, setCode] = useState("");
  const verify = trpc.auth.loginMfa.useMutation({
    onSuccess: (r) => onSignedIn(r.token),
    onError: (e) => {
      toast.error(e.message);
      setCode("");
      // The five minutes or the five guesses are over.
      if (e.data?.code === "PRECONDITION_FAILED") onBack();
    },
  });
  const send = (value: string) => {
    if (!verify.isPending) verify.mutate({ pendingToken, code: value.trim(), embedded: EMBEDDED });
  };
  const ready = backup ? BACKUP_CODE.test(code.trim()) : code.length === 6;
  return (
    <form
      className="space-y-4"
      onSubmit={(e) => {
        e.preventDefault();
        if (ready) send(code);
      }}
    >
      <p className="text-sm text-muted-foreground">{backup ? t.mfa.loginBackupHint : t.mfa.loginHint}</p>
      {backup ? (
        <div className="space-y-1.5">
          <Label htmlFor="backup-code">{t.mfa.backupCodeLabel}</Label>
          <Input id="backup-code" className="font-mono" autoComplete="off" autoFocus placeholder="xxxx-xxxx" value={code} onChange={(e) => setCode(e.target.value)} />
        </div>
      ) : (
        <div className="flex justify-center">
          <CodeInput autoFocus value={code} onChange={setCode} onComplete={send} />
        </div>
      )}
      <Button type="submit" className="w-full" disabled={!ready || verify.isPending}>
        {verify.isPending ? <Loader2 className="mr-1 h-4 w-4 animate-spin" /> : null}
        {t.mfa.verify}
      </Button>
      <div className="flex items-center justify-between text-sm">
        <button
          type="button"
          className="text-amber-600 hover:underline"
          onClick={() => {
            setBackup(!backup);
            setCode("");
          }}
        >
          {backup ? t.mfa.useTotpInstead : t.mfa.useBackupInstead}
        </button>
        <button type="button" className="text-muted-foreground hover:underline" onClick={onBack}>
          {t.common.cancel}
        </button>
      </div>
    </form>
  );
}
