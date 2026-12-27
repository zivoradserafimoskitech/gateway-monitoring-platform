// The customers of the platform: for platform administrators, while they look
// at all of them.
import { useState } from "react";
import { Loader2, Plus } from "lucide-react";
import { toast } from "sonner";
import { trpc } from "@/providers/trpc";
import { useAccess } from "@/hooks/use-access";
import { useI18n } from "@/i18n";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";

export function OrganizationsCard() {
  const { t } = useI18n();
  const { wholePlatform } = useAccess();
  const utils = trpc.useUtils();
  const orgs = trpc.orgs.list.useQuery(undefined, { enabled: wholePlatform });
  const [name, setName] = useState("");
  const create = trpc.orgs.create.useMutation({
    onSuccess: () => {
      void utils.orgs.list.invalidate();
      void utils.orgs.myOrgs.invalidate();
      setName("");
      toast.success(t.orgs.created);
    },
    onError: (e) => toast.error(e.message),
  });
  if (!wholePlatform) return null;

  return (
    <Card>
      <CardHeader>
        <CardTitle>{t.orgs.title}</CardTitle>
        <CardDescription>{t.orgs.hint}</CardDescription>
      </CardHeader>
      <CardContent className="space-y-4">
        <form
          className="flex gap-2"
          onSubmit={(e) => {
            e.preventDefault();
            if (name.trim()) create.mutate({ name: name.trim() });
          }}
        >
          <Input className="max-w-64" placeholder={t.orgs.namePlaceholder} aria-label={t.orgs.namePlaceholder} value={name} onChange={(e) => setName(e.target.value)} />
          <Button type="submit" size="sm" className="h-9" disabled={create.isPending || !name.trim()}>
            {create.isPending ? <Loader2 className="h-4 w-4 animate-spin" /> : <Plus className="h-4 w-4" />}
            {t.common.add}
          </Button>
        </form>
        <Table>
          <TableHeader>
            <TableRow>
              <TableHead>#</TableHead>
              <TableHead>{t.orgs.name}</TableHead>
              <TableHead>{t.orgs.users}</TableHead>
              <TableHead>{t.common.sites}</TableHead>
              <TableHead>{t.orgs.gateways}</TableHead>
              <TableHead>{t.orgs.devices}</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {(orgs.data ?? []).map((o) => (
              <TableRow key={o.id}>
                <TableCell className="font-mono text-xs">{o.id}</TableCell>
                <TableCell>{o.name}</TableCell>
                <TableCell>{o.counts.users}</TableCell>
                <TableCell>{o.counts.sites}</TableCell>
                <TableCell>{o.counts.gateways}</TableCell>
                <TableCell>{o.counts.devices}</TableCell>
              </TableRow>
            ))}
          </TableBody>
        </Table>
      </CardContent>
    </Card>
  );
}
