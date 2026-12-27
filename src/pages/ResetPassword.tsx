// Behind the link in the mail for a forgotten password: /reset#<token>.
import { useState } from "react";
import { useLocation, useNavigate } from "react-router";
import { KeyRound, Loader2 } from "lucide-react";
import { toast } from "sonner";
import { trpc } from "@/providers/trpc";
import { useI18n } from "@/i18n";
import { Button } from "@/components/ui/button";
import { AccountPage } from "@/components/account/AccountPage";
import { NewPasswordFields } from "@/components/account/password";

export default function ResetPassword() {
  const { t } = useI18n();
  const navigate = useNavigate();
  const token = useLocation().hash.slice(1);
  const utils = trpc.useUtils();
  const [password, setPassword] = useState<string | null>(null);
  const reset = trpc.auth.resetPassword.useMutation({
    onSuccess: async () => {
      toast.success(t.auth.resetDone);
      await utils.auth.me.invalidate(); // it ended every session, also one open here
      void navigate("/", { replace: true });
    },
    onError: (e) => toast.error(e.message),
  });
  return (
    <AccountPage icon={KeyRound} title={t.auth.newPasswordTitle}>
      <form
        className="space-y-4"
        onSubmit={(e) => {
          e.preventDefault();
          if (password) reset.mutate({ token, password });
        }}
      >
        <NewPasswordFields id="reset" onChange={setPassword} />
        <Button type="submit" className="w-full" disabled={!password || reset.isPending}>
          {reset.isPending ? <Loader2 className="mr-1 h-4 w-4 animate-spin" /> : null}
          {t.common.save}
        </Button>
        <Button type="button" variant="ghost" className="w-full" onClick={() => void navigate("/", { replace: true })}>
          {t.auth.backToSignIn}
        </Button>
      </form>
    </AccountPage>
  );
}
