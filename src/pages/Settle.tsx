// What stands between signing in and the application: a password somebody else
// chose, a second factor the organisation asks for, or no organisation at all.
// The server lets nothing else through until it is settled (api/middleware.ts).
import { Building2, KeyRound, LogOut, ShieldCheck } from "lucide-react";
import { trpc, type Outputs } from "@/providers/trpc";
import { useI18n } from "@/i18n";
import { useSignOut } from "@/hooks/use-sign-out";
import { Button } from "@/components/ui/button";
import { AccountPage } from "@/components/account/AccountPage";
import { ChangePasswordForm } from "@/components/account/password";
import { MfaSetup } from "@/components/account/MfaSetup";
import { OrgSwitcher } from "@/components/OrgSwitcher";

type Me = NonNullable<Outputs["auth"]["me"]["user"]>;

export default function Settle({ me }: { me: Me }) {
  const { t } = useI18n();
  const utils = trpc.useUtils();
  const signOut = useSignOut();
  const out = (
    <div className="flex flex-wrap items-center justify-between gap-2 border-t pt-4 text-sm text-muted-foreground">
      <span className="truncate">{me.email}</span>
      <span className="flex items-center gap-2">
        <OrgSwitcher />
        <Button variant="ghost" size="sm" onClick={signOut}>
          <LogOut className="h-4 w-4" /> {t.auth.signOut}
        </Button>
      </span>
    </div>
  );
  if (me.pending === "password") {
    return (
      <AccountPage icon={KeyRound} title={t.auth.newPasswordTitle} hint={t.auth.newPasswordHint}>
        <ChangePasswordForm />
        {out}
      </AccountPage>
    );
  }
  if (me.pending === "mfa") {
    return (
      <AccountPage icon={ShieldCheck} title={t.mfa.loginTitle} hint={t.mfa.requiredHint}>
        <MfaSetup onDone={() => void utils.auth.me.invalidate()} />
        {out}
      </AccountPage>
    );
  }
  return (
    <AccountPage icon={Building2} title={t.auth.noOrgTitle} hint={t.auth.noOrgHint}>
      {out}
    </AccountPage>
  );
}
