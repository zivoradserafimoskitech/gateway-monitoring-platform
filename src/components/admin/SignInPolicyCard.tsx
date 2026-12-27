// Whether everybody in the organisation signs in with two steps.
import { toast } from "sonner";
import { trpc } from "@/providers/trpc";
import { useAccess } from "@/hooks/use-access";
import { useI18n } from "@/i18n";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Label } from "@/components/ui/label";
import { Switch } from "@/components/ui/switch";

export function SignInPolicyCard() {
  const { t } = useI18n();
  const { user, isAdmin } = useAccess();
  const utils = trpc.useUtils();
  const oneOrg = isAdmin && user?.orgId != null && !user.isSuperadmin;
  const policy = trpc.orgs.signInPolicy.useQuery(undefined, { enabled: oneOrg });
  const set = trpc.orgs.setRequireMfa.useMutation({
    onSuccess: () => {
      void utils.orgs.signInPolicy.invalidate();
      void utils.auth.me.invalidate(); // it may be their own turn now
      toast.success(t.common.saved);
    },
    onError: (e) => toast.error(e.message),
  });
  if (!oneOrg || !policy.data) return null;
  const { requireMfa, requiredByPlatform, available } = policy.data;
  return (
    <Card>
      <CardHeader>
        <CardTitle>{t.policy.title}</CardTitle>
        <CardDescription>{t.policy.hint}</CardDescription>
      </CardHeader>
      <CardContent className="space-y-2">
        <div className="flex items-center gap-3">
          <Switch
            id="require-mfa"
            checked={requireMfa || requiredByPlatform}
            disabled={requiredByPlatform || !available || set.isPending}
            onCheckedChange={(required) => set.mutate({ required })}
          />
          <Label htmlFor="require-mfa">{t.policy.requireMfa}</Label>
        </div>
        {requiredByPlatform ? <p className="text-xs text-muted-foreground">{t.policy.byPlatform}</p> : null}
        {!available ? <p className="text-xs text-amber-700 dark:text-amber-400">{t.mfa.serverNotConfigured}</p> : null}
      </CardContent>
    </Card>
  );
}
