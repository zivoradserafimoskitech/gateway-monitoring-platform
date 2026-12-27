import { useState } from "react";
import { useSearchParams } from "react-router";
import { useI18n } from "@/i18n";
import { AccountPage } from "@/components/account/AccountPage";
import { SignIn } from "@/components/account/SignIn";

export default function Login() {
  const { t } = useI18n();
  // Sent back by the callback of an identity provider that said no. Only that
  // it did not work: the provider's own words are not ours to repeat, and why
  // would tell a stranger who has an account here. The server's log says why.
  const [params] = useSearchParams();
  const [ssoFailed] = useState(params.get("sso") === "failed");
  return (
    <AccountPage title={t.appName}>
      {ssoFailed ? <p className="text-sm text-red-600">{t.auth.ssoFailed}</p> : null}
      <SignIn />
    </AccountPage>
  );
}
