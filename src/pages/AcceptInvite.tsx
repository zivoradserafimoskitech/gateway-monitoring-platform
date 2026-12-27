// Behind an invitation: /invite#<token> (older links have it in the path).
//
// Somebody new makes an account here. Somebody who has one signs in to it and
// says yes: an invitation alone lets nobody join an account to an organisation.
import { useQuery } from "@tanstack/react-query";
import { useState } from "react";
import { useLocation, useNavigate } from "react-router";
import { Loader2, MailOpen } from "lucide-react";
import { toast } from "sonner";
import { EMBEDDED, forgetEverything, setSessionToken, trpc } from "@/providers/trpc";
import { useI18n } from "@/i18n";
import { useSignOut } from "@/hooks/use-sign-out";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { AccountPage } from "@/components/account/AccountPage";
import { NewPasswordFields } from "@/components/account/password";
import { SignIn } from "@/components/account/SignIn";
import Settle from "./Settle";

export default function AcceptInvite() {
  const { t } = useI18n();
  const { hash, pathname } = useLocation();
  const navigate = useNavigate();
  const token = hash.slice(1) || pathname.split("/")[2] || "";
  const me = trpc.auth.me.useQuery().data?.user;
  const signOut = trpc.auth.logout.useMutation({ onSuccess: () => void forgetEverything() });
  const leave = useSignOut();
  const { client } = trpc.useUtils();
  const invite = useQuery({
    queryKey: ["invitation", token],
    queryFn: () => client.people.inviteInfo.mutate({ token }),
    retry: false,
  });
  const [name, setName] = useState("");
  const [password, setPassword] = useState<string | null>(null);
  const goIn = async () => {
    await forgetEverything();
    void navigate("/", { replace: true });
  };
  // A new account signs in the ordinary way, with the password just chosen;
  // where that does not finish it, the sign-in page asks for the rest.
  const signIn = trpc.auth.login.useMutation({
    onSuccess: (r) => {
      if (!r.mfaRequired) setSessionToken(r.token);
    },
    onSettled: goIn,
  });
  const accept = trpc.people.acceptInvite.useMutation({
    onSuccess: (r) => {
      toast.success(r.existingAccount ? t.people.joined : t.people.accountMade);
      if (r.existingAccount || !password) void goIn();
      else signIn.mutate({ email: r.email, password, embedded: EMBEDDED });
    },
    onError: (e) => toast.error(e.message),
  });

  if (invite.isPending) return <AccountPage icon={MailOpen} title={t.people.invitation} hint={t.common.loading} />;
  const i = invite.data;
  if (!i || i.state !== "usable") {
    return (
      <AccountPage icon={MailOpen} title={t.people.invitation} hint={i ? t.people.states[i.state] : invite.error?.message}>
        <p className="text-sm">{t.people.askAgain}</p>
        <Button variant="outline" className="w-full" onClick={() => void navigate("/", { replace: true })}>
          {me ? t.common.backToDashboard : t.auth.backToSignIn}
        </Button>
      </AccountPage>
    );
  }

  const hint = t.people.invitedAs.replace("{org}", i.orgName).replace("{role}", t.roles[i.role]);
  if (!i.existingAccount) {
    return (
      <AccountPage icon={MailOpen} title={t.people.invitation} hint={hint}>
        <form
          className="space-y-4"
          onSubmit={(e) => {
            e.preventDefault();
            if (password && name.trim()) accept.mutate({ token, name: name.trim(), password });
          }}
        >
          <div className="space-y-1.5">
            <Label htmlFor="invite-email">{t.auth.email}</Label>
            <Input id="invite-email" type="email" autoComplete="username" readOnly value={i.email} />
          </div>
          <div className="space-y-1.5">
            <Label htmlFor="invite-name">{t.admin.fullName}</Label>
            <Input id="invite-name" autoComplete="name" value={name} onChange={(e) => setName(e.target.value)} />
          </div>
          <NewPasswordFields id="invite" onChange={setPassword} />
          <Button type="submit" className="w-full" disabled={!password || !name.trim() || accept.isPending || signIn.isPending}>
            {accept.isPending || signIn.isPending ? <Loader2 className="mr-1 h-4 w-4 animate-spin" /> : null}
            {t.people.makeAccount}
          </Button>
        </form>
      </AccountPage>
    );
  }
  if (!me) {
    return (
      <AccountPage icon={MailOpen} title={t.people.invitation} hint={hint}>
        <p className="text-sm">{t.people.signInToAccept}</p>
        <SignIn email={i.email} />
      </AccountPage>
    );
  }
  if (me.email !== i.email) {
    return (
      <AccountPage icon={MailOpen} title={t.people.invitation} hint={hint}>
        <p className="text-sm">{t.people.otherAccount.replace("{mine}", me.email).replace("{theirs}", i.email)}</p>
        <Button className="w-full" disabled={signOut.isPending} onClick={() => signOut.mutate()}>
          {t.auth.signOut}
        </Button>
      </AccountPage>
    );
  }
  if (me.pending === "password") return <Settle me={me} />;
  return (
    <AccountPage icon={MailOpen} title={t.people.invitation} hint={hint}>
      <Button className="w-full" disabled={accept.isPending} onClick={() => accept.mutate({ token })}>
        {accept.isPending ? <Loader2 className="mr-1 h-4 w-4 animate-spin" /> : null}
        {t.people.accept}
      </Button>
      <Button variant="ghost" className="w-full" onClick={leave}>
        {t.auth.signOut}
      </Button>
    </AccountPage>
  );
}
