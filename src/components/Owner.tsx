// Whose something is: a rule, a channel, a key, a person.
import { trpc } from "@/providers/trpc";
import { useAccess } from "@/hooks/use-access";
import type { useOwner } from "@/hooks/use-owner";
import { useI18n } from "@/i18n";
import { Label } from "@/components/ui/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";

const EVERYBODY = "everybody";

export function OwnerField({
  id,
  choice: { asked, everybody, owner, setOwner },
  except = [],
}: {
  id: string;
  choice: ReturnType<typeof useOwner>;
  /** Organisations that are not offered. */
  except?: number[];
}) {
  const { t } = useI18n();
  const orgs = trpc.orgs.list.useQuery(undefined, { enabled: asked });
  if (!asked) return null;
  return (
    <div className="space-y-1.5">
      <Label htmlFor={id}>{everybody ? t.common.forWhom : t.orgs.one}</Label>
      <Select value={owner === undefined ? "" : (owner?.toString() ?? EVERYBODY)} onValueChange={(v) => setOwner(v === EVERYBODY ? null : Number(v))}>
        <SelectTrigger id={id} className="w-full">
          <SelectValue placeholder={t.admin.chooseOrg} />
        </SelectTrigger>
        <SelectContent>
          {everybody ? <SelectItem value={EVERYBODY}>{t.common.everybody}</SelectItem> : null}
          {(orgs.data ?? [])
            .filter((o) => !except.includes(o.id))
            .map((o) => (
              <SelectItem key={o.id} value={String(o.id)}>
                {o.name}
              </SelectItem>
            ))}
        </SelectContent>
      </Select>
    </div>
  );
}

/** Next to a name: that it holds for everybody, or, for who sees them all,
 *  whose it is. */
export function OwnerBadge({ of }: { of: { orgId: number | null; orgName: string | null } }) {
  const { t } = useI18n();
  const { user, wholePlatform } = useAccess();
  const text = of.orgId === null ? (user ? t.common.everybody : null) : wholePlatform ? of.orgName : null;
  if (!text) return null;
  return <span className="ml-2 inline-block rounded-full bg-muted px-2 py-0.5 text-xs font-normal text-muted-foreground">{text}</span>;
}
