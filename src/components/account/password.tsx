// Choosing a password: at a sign-in that asks for a new one, on the account
// page, behind a mailed link and with an invitation.
import { useState } from "react";
import { Loader2 } from "lucide-react";
import { toast } from "sonner";
import { trpc } from "@/providers/trpc";
import { useI18n } from "@/i18n";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";

export const PASSWORD_MIN = 8;

/** A new password, typed twice; handed on once it is long enough and both agree. */
export function NewPasswordFields({ id, onChange }: { id: string; onChange: (password: string | null) => void }) {
  const { t } = useI18n();
  const [first, setFirst] = useState("");
  const [second, setSecond] = useState("");
  const report = (a: string, b: string) => {
    setFirst(a);
    setSecond(b);
    onChange(a.length >= PASSWORD_MIN && a === b ? a : null);
  };
  return (
    <>
      <div className="space-y-1.5">
        <Label htmlFor={`${id}-new`}>{t.admin.newPassword}</Label>
        <Input id={`${id}-new`} type="password" autoComplete="new-password" value={first} onChange={(e) => report(e.target.value, second)} />
        <p className="text-xs text-muted-foreground">{t.admin.passwordRule}</p>
      </div>
      <div className="space-y-1.5">
        <Label htmlFor={`${id}-again`}>{t.admin.confirmPassword}</Label>
        <Input id={`${id}-again`} type="password" autoComplete="new-password" value={second} onChange={(e) => report(first, e.target.value)} />
        {second && first !== second ? <p className="text-xs text-red-600">{t.admin.passwordMismatch}</p> : null}
      </div>
    </>
  );
}

/** Another password for one's own account. */
export function ChangePasswordForm() {
  const { t } = useI18n();
  const utils = trpc.useUtils();
  const [current, setCurrent] = useState("");
  const [next, setNext] = useState<string | null>(null);
  const [round, setRound] = useState(0);
  const change = trpc.auth.changePassword.useMutation({
    onSuccess: () => {
      setCurrent("");
      setNext(null);
      setRound((n) => n + 1);
      toast.success(t.admin.passwordChanged);
      void utils.auth.me.invalidate();
    },
    onError: (e) => toast.error(e.message),
  });
  return (
    <form
      className="space-y-3"
      onSubmit={(e) => {
        e.preventDefault();
        if (next) change.mutate({ currentPassword: current, newPassword: next });
      }}
    >
      <div className="space-y-1.5">
        <Label htmlFor="current-password">{t.mfa.passwordLabel}</Label>
        <Input id="current-password" type="password" autoComplete="current-password" value={current} onChange={(e) => setCurrent(e.target.value)} />
      </div>
      <NewPasswordFields key={round} id="own-password" onChange={setNext} />
      <Button type="submit" disabled={!current || !next || change.isPending}>
        {change.isPending ? <Loader2 className="mr-1 h-4 w-4 animate-spin" /> : null}
        {t.admin.changePassword}
      </Button>
    </form>
  );
}
