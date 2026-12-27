// The questions of the people list.
import { useState, type ReactNode } from "react";
import { Loader2, RefreshCw } from "lucide-react";
import { toast } from "sonner";
import type { Role } from "@contracts/roles";
import { trpc, type Outputs } from "@/providers/trpc";
import { useAccess } from "@/hooks/use-access";
import { useI18n } from "@/i18n";
import { CopyButton } from "@/components/CopyButton";
import { PASSWORD_MIN } from "@/components/account/password";
import { RoleSelect } from "@/components/RoleSelect";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";

type Person = Outputs["people"]["list"][number];

function Question({
  title,
  hint,
  children,
  action,
  destructive,
  ready = true,
  pending,
  onClose,
  onConfirm,
}: {
  title: string;
  hint?: ReactNode;
  children?: ReactNode;
  action: string;
  destructive?: boolean;
  ready?: boolean;
  pending: boolean;
  onClose: () => void;
  onConfirm: () => void;
}) {
  const { t } = useI18n();
  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogContent>
        <form
          className="space-y-4"
          onSubmit={(e) => {
            e.preventDefault();
            if (ready && !pending) onConfirm();
          }}
        >
          <DialogHeader>
            <DialogTitle>{title}</DialogTitle>
            {hint ? <DialogDescription>{hint}</DialogDescription> : null}
          </DialogHeader>
          {children}
          <DialogFooter>
            <Button type="button" variant="outline" onClick={onClose}>
              {t.common.cancel}
            </Button>
            <Button type="submit" variant={destructive ? "destructive" : "default"} disabled={!ready || pending}>
              {pending ? <Loader2 className="h-4 w-4 animate-spin" /> : null}
              {action}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

export function ConfirmDialog(props: { title: string; hint: string; action: string; pending: boolean; onClose: () => void; onConfirm: () => void }) {
  return <Question destructive {...props} />;
}

/** Which organisation: asked only of who looks at all of them. */
function OrgField({ value, onChange, except = [] }: { value: number | null; onChange: (id: number) => void; except?: number[] }) {
  const { t } = useI18n();
  const { wholePlatform } = useAccess();
  const orgs = trpc.orgs.list.useQuery(undefined, { enabled: wholePlatform });
  if (!wholePlatform) return null;
  return (
    <div className="space-y-1.5">
      <Label htmlFor="person-org">{t.orgs.one}</Label>
      <Select value={value === null ? "" : String(value)} onValueChange={(v) => onChange(Number(v))}>
        <SelectTrigger id="person-org">
          <SelectValue placeholder={t.admin.chooseOrg} />
        </SelectTrigger>
        <SelectContent>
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

function RoleField({ value, onChange }: { value: Role; onChange: (role: Role) => void }) {
  const { t } = useI18n();
  return (
    <div className="space-y-1.5">
      <Label htmlFor="person-role">{t.people.role}</Label>
      <RoleSelect id="person-role" className="w-full" value={value} onChange={onChange} />
    </div>
  );
}

/** Enough to be typed over the phone, and nothing anybody would guess. */
function randomPassword(): string {
  const letters = "abcdefghjkmnpqrstuvwxyz23456789";
  const pick = (n: number) => Array.from(crypto.getRandomValues(new Uint32Array(n)), (x) => letters[x % letters.length]).join("");
  return `${pick(4)}-${pick(4)}-${pick(4)}`;
}

function TemporaryPasswordField({ value, onChange }: { value: string; onChange: (v: string) => void }) {
  const { t } = useI18n();
  return (
    <div className="space-y-1.5">
      <Label htmlFor="temporary-password">{t.people.temporaryPassword}</Label>
      <div className="flex gap-2">
        <Input id="temporary-password" className="font-mono" autoComplete="off" value={value} onChange={(e) => onChange(e.target.value)} />
        <Button type="button" variant="outline" size="icon" aria-label={t.people.anotherPassword} onClick={() => onChange(randomPassword())}>
          <RefreshCw className="h-4 w-4" />
        </Button>
        <CopyButton text={value} />
      </div>
      <p className="text-xs text-muted-foreground">{t.people.temporaryHint}</p>
    </div>
  );
}

export function InviteDialog({ onClose }: { onClose: () => void }) {
  const { t } = useI18n();
  const { wholePlatform } = useAccess();
  const utils = trpc.useUtils();
  const [email, setEmail] = useState("");
  const [role, setRole] = useState<Role>("viewer");
  const [orgId, setOrgId] = useState<number | null>(null);
  const invite = trpc.people.invite.useMutation({
    onSuccess: () => void utils.people.invites.invalidate(),
    onError: (e) => toast.error(e.message),
  });

  if (invite.data) {
    const { link, emailed, ttlDays } = invite.data;
    return (
      <Dialog open onOpenChange={(open) => !open && onClose()}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>{t.people.invited}</DialogTitle>
            <DialogDescription>
              {(emailed ? t.people.linkMailed : t.people.linkNotMailed).replace("{email}", invite.variables.email).replace("{days}", String(ttlDays))}
            </DialogDescription>
          </DialogHeader>
          <div className="flex items-center gap-2">
            <code className="flex-1 rounded bg-muted px-2 py-1 font-mono text-xs break-all">{link}</code>
            <CopyButton text={link} />
          </div>
          <DialogFooter>
            <Button onClick={onClose}>{t.common.close}</Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    );
  }
  return (
    <Question
      title={t.people.invite}
      hint={t.people.inviteHint}
      action={t.people.invite}
      ready={/^\S+@\S+\.\S+$/.test(email.trim()) && (!wholePlatform || orgId !== null)}
      pending={invite.isPending}
      onClose={onClose}
      onConfirm={() => invite.mutate({ email: email.trim(), role, ...(orgId !== null ? { orgId } : {}) })}
    >
      <div className="space-y-1.5">
        <Label htmlFor="invite-to">{t.auth.email}</Label>
        <Input id="invite-to" type="email" autoFocus value={email} onChange={(e) => setEmail(e.target.value)} />
      </div>
      <OrgField value={orgId} onChange={setOrgId} />
      <RoleField value={role} onChange={setRole} />
    </Question>
  );
}

export function NewAccountDialog({ onClose }: { onClose: () => void }) {
  const { t } = useI18n();
  const { wholePlatform } = useAccess();
  const utils = trpc.useUtils();
  const [email, setEmail] = useState("");
  const [name, setName] = useState("");
  const [password, setPassword] = useState(randomPassword);
  const [role, setRole] = useState<Role>("viewer");
  const [orgId, setOrgId] = useState<number | null>(null);
  const create = trpc.people.create.useMutation({
    onSuccess: () => {
      void utils.people.list.invalidate();
      toast.success(t.people.accountMade);
      onClose();
    },
    onError: (e) => toast.error(e.message),
  });
  return (
    <Question
      title={t.people.newAccount}
      hint={t.people.newAccountHint}
      action={t.common.add}
      ready={/^\S+@\S+\.\S+$/.test(email.trim()) && name.trim() !== "" && password.length >= PASSWORD_MIN && (!wholePlatform || orgId !== null)}
      pending={create.isPending}
      onClose={onClose}
      onConfirm={() => create.mutate({ email: email.trim(), name: name.trim(), password, role, ...(orgId !== null ? { orgId } : {}) })}
    >
      <div className="space-y-1.5">
        <Label htmlFor="account-email">{t.auth.email}</Label>
        <Input id="account-email" type="email" autoComplete="off" value={email} onChange={(e) => setEmail(e.target.value)} />
      </div>
      <div className="space-y-1.5">
        <Label htmlFor="account-name">{t.admin.fullName}</Label>
        <Input id="account-name" autoComplete="off" value={name} onChange={(e) => setName(e.target.value)} />
      </div>
      <OrgField value={orgId} onChange={setOrgId} />
      <RoleField value={role} onChange={setRole} />
      <TemporaryPasswordField value={password} onChange={setPassword} />
    </Question>
  );
}

export function TemporaryPasswordDialog({ person, onClose }: { person: Person; onClose: () => void }) {
  const { t } = useI18n();
  const utils = trpc.useUtils();
  const [password, setPassword] = useState(randomPassword);
  const reset = trpc.people.resetPassword.useMutation({
    onSuccess: () => {
      void utils.people.list.invalidate();
      toast.success(t.people.passwordReset);
      onClose();
    },
    onError: (e) => toast.error(e.message),
  });
  return (
    <Question
      title={`${t.people.giveTemporary}: ${person.name}`}
      hint={t.people.giveTemporaryHint}
      action={t.common.save}
      ready={password.length >= PASSWORD_MIN}
      pending={reset.isPending}
      onClose={onClose}
      onConfirm={() => reset.mutate({ userId: person.id, password })}
    >
      <TemporaryPasswordField value={password} onChange={setPassword} />
    </Question>
  );
}

export function AddToOrgDialog({ person, onClose }: { person: Person; onClose: () => void }) {
  const { t } = useI18n();
  const utils = trpc.useUtils();
  const [orgId, setOrgId] = useState<number | null>(null);
  const [role, setRole] = useState<Role>("viewer");
  const add = trpc.people.setRole.useMutation({
    onSuccess: () => {
      void utils.people.list.invalidate();
      void utils.orgs.list.invalidate();
      toast.success(t.common.saved);
      onClose();
    },
    onError: (e) => toast.error(e.message),
  });
  return (
    <Question
      title={`${t.people.addToOrg}: ${person.name}`}
      action={t.common.add}
      ready={orgId !== null}
      pending={add.isPending}
      onClose={onClose}
      onConfirm={() => orgId !== null && add.mutate({ userId: person.id, orgId, role })}
    >
      <OrgField value={orgId} onChange={setOrgId} except={person.memberships.map((m) => m.orgId)} />
      <RoleField value={role} onChange={setRole} />
    </Question>
  );
}
