import { toast } from "sonner";
import { trpc } from "@/providers/trpc";
import { useAccess } from "@/hooks/use-access";
import { useI18n } from "@/i18n";
import { fmtTime } from "@/components/shared";
import { Button } from "@/components/ui/button";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";

/** The invitations still on their way, and what became of the others. */
export function InvitationsTable() {
  const { t } = useI18n();
  const { wholePlatform } = useAccess();
  const utils = trpc.useUtils();
  const invites = trpc.people.invites.useQuery();
  const revoke = trpc.people.revokeInvite.useMutation({
    onSuccess: () => void utils.people.invites.invalidate(),
    onError: (e) => toast.error(e.message),
  });
  if (!invites.data?.length) return null;
  return (
    <div>
      <h3 className="mb-1 text-sm font-semibold">{t.people.invitations}</h3>
      <Table>
        <TableHeader>
          <TableRow>
            <TableHead>{t.auth.email}</TableHead>
            {wholePlatform ? <TableHead>{t.orgs.one}</TableHead> : null}
            <TableHead>{t.people.role}</TableHead>
            <TableHead>{t.common.status}</TableHead>
            <TableHead>{t.people.expires}</TableHead>
            <TableHead />
          </TableRow>
        </TableHeader>
        <TableBody>
          {invites.data.map((i) => (
            <TableRow key={i.id}>
              <TableCell className="text-sm">{i.email}</TableCell>
              {wholePlatform ? <TableCell className="text-sm">{i.orgName}</TableCell> : null}
              <TableCell className="text-sm">{t.roles[i.role]}</TableCell>
              <TableCell className="text-sm text-muted-foreground">{t.people.states[i.state]}</TableCell>
              <TableCell className="text-sm whitespace-nowrap text-muted-foreground">{fmtTime(i.expiresAt)}</TableCell>
              <TableCell className="text-right">
                {i.state === "usable" ? (
                  <Button size="sm" variant="ghost" disabled={revoke.isPending} onClick={() => revoke.mutate({ id: i.id })}>
                    {t.people.revoke}
                  </Button>
                ) : null}
              </TableCell>
            </TableRow>
          ))}
        </TableBody>
      </Table>
    </div>
  );
}
