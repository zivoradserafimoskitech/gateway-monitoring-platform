// What somebody may do in an organisation (contracts/roles.ts), with a line on
// what each role means: the words alone do not say who may move a setpoint.
import { ROLES, type Role } from "@contracts/roles";
import { useI18n } from "@/i18n";
import { cn } from "@/lib/utils";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";

export function RoleSelect({
  value,
  onChange,
  disabled,
  className,
  id,
}: {
  value: Role;
  onChange: (role: Role) => void;
  disabled?: boolean;
  className?: string;
  id?: string;
}) {
  const { t } = useI18n();
  return (
    <Select value={value} disabled={disabled} onValueChange={(v) => onChange(v as Role)}>
      <SelectTrigger id={id} className={cn("w-40", className)} aria-label={t.people.role}>
        {/* The word alone; and the list places itself by this element. */}
        <SelectValue>{t.roles[value]}</SelectValue>
      </SelectTrigger>
      <SelectContent>
        {ROLES.map((r) => (
          <SelectItem key={r} value={r}>
            <span className="flex max-w-64 flex-col">
              {t.roles[r]}
              <span className="text-xs text-muted-foreground">{t.roles.means[r]}</span>
            </span>
          </SelectItem>
        ))}
      </SelectContent>
    </Select>
  );
}
