// Which organisation one is looking at. Nothing where there is no choice.
//
// The page starts afresh after a switch: every list in it belongs to the
// organisation before, and what is open (a device, a draft) does not exist in
// the next one.
import { Building2, Check, Globe, Loader2 } from "lucide-react";
import { toast } from "sonner";
import { trpc } from "@/providers/trpc";
import { useI18n } from "@/i18n";
import { useAccess } from "@/hooks/use-access";
import { Button } from "@/components/ui/button";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";

export function OrgSwitcher() {
  const { t } = useI18n();
  const { user } = useAccess();
  const mine = trpc.orgs.myOrgs.useQuery(undefined, { enabled: user !== null });
  const switchOrg = trpc.orgs.switchOrg.useMutation({
    onSuccess: () => window.location.assign("/"),
    onError: (e) => toast.error(e.message),
  });

  if (!mine.data || !user) return null;
  const { activeOrgId, orgs } = mine.data;
  if (orgs.length < 2 && !user.platformAdmin) return null;
  const choose = (orgId: number | null) => {
    if (orgId !== activeOrgId) switchOrg.mutate({ orgId });
  };
  const active = activeOrgId === null ? t.orgs.all : (orgs.find((o) => o.orgId === activeOrgId)?.name ?? t.orgs.one);

  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button variant="outline" size="sm" className="gap-2" disabled={switchOrg.isPending} aria-label={`${t.orgs.one}: ${active}`}>
          {switchOrg.isPending ? <Loader2 className="h-4 w-4 animate-spin" /> : <Building2 className="h-4 w-4" />}
          <span className="hidden max-w-40 truncate sm:inline">{active}</span>
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end">
        {user.platformAdmin ? (
          <>
            <DropdownMenuItem onClick={() => choose(null)}>
              <Globe className="h-4 w-4" />
              <span className="flex-1">{t.orgs.all}</span>
              {activeOrgId === null ? <Check className="h-4 w-4" /> : null}
            </DropdownMenuItem>
            <DropdownMenuSeparator />
          </>
        ) : null}
        {orgs.map((o) => (
          <DropdownMenuItem key={o.orgId} onClick={() => choose(o.orgId)}>
            <span className="flex-1">{o.name}</span>
            {user.platformAdmin ? null : <span className="ml-3 text-xs text-muted-foreground">{t.roles[o.role]}</span>}
            {o.orgId === activeOrgId ? <Check className="h-4 w-4" /> : null}
          </DropdownMenuItem>
        ))}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
