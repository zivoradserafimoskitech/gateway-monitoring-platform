import { useAccess } from "@/hooks/use-access";
import { useI18n } from "@/i18n";
import { ChangePasswordForm } from "@/components/account/password";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";

export function ChangePasswordCard() {
  const { t } = useI18n();
  const { user } = useAccess();
  // Nobody signed in (demo mode), or somebody who signs in elsewhere.
  if (!user?.hasPassword) return null;
  return (
    <Card>
      <CardHeader>
        <CardTitle>{t.admin.changePassword}</CardTitle>
        <CardDescription>{t.admin.changePasswordHint}</CardDescription>
      </CardHeader>
      <CardContent className="max-w-sm">
        <ChangePasswordForm />
      </CardContent>
    </Card>
  );
}
