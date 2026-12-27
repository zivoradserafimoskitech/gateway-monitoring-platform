// The questions of the people list.
import { useState } from "react";
import { RefreshCw } from "lucide-react";
import { toast } from "sonner";
import type { Role } from "@contracts/roles";
import { trpc, type Outputs } from "@/providers/trpc";
import { useOwner } from "@/hooks/use-owner";
import { useI18n } from "@/i18n";
import { CopyButton } from "@/components/CopyButton";
import { FormDialog } from "@/components/FormDialog";
import { OwnerField } from "@/components/Owner";
import { PASSWORD_MIN } from "@/components/account/password";
import { RoleSelect } from "@/components/RoleSelect";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";

type Person = Outputs["people"]["list"][number];

export function ConfirmDialog(props: { title: string; hint: string; action: string; pending: boolean; onClose: () => void; onConfirm: () => void }) {
  return <FormDialog destructive {...props} />;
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
  const utils = trpc.useUtils();
  const [email, setEmail] = useState("");
  const [role, setRole] = useState<Role>("viewer");
  const org = useOwner({ everybody: false });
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
    <FormDialog
      title={t.people.invite}
      hint={t.people.inviteHint}
      action={t.people.invite}
      ready={/^\S+@\S+\.\S+$/.test(email.trim()) && org.known}
      pending={invite.isPending}
      onClose={onClose}
      onConfirm={() => invite.mutate({ email: email.trim(), role, orgId: org.owner ?? undefined })}
    >
      <div className="space-y-1.5">
        <Label htmlFor="invite-to">{t.auth.email}</Label>
        <Input id="invite-to" type="email" autoFocus value={email} onChange={(e) => setEmail(e.target.value)} />
      </div>
      <OwnerField id="person-org" choice={org} />
      <RoleField value={role} onChange={setRole} />
    </FormDialog>
  );
}

export function NewAccountDialog({ onClose }: { onClose: () => void }) {
  const { t } = useI18n();
  const utils = trpc.useUtils();
  const [email, setEmail] = useState("");
  const [name, setName] = useState("");
  const [password, setPassword] = useState(randomPassword);
  const [role, setRole] = useState<Role>("viewer");
  const org = useOwner({ everybody: false });
  const create = trpc.people.create.useMutation({
    onSuccess: () => {
      void utils.people.list.invalidate();
      toast.success(t.people.accountMade);
      onClose();
    },
    onError: (e) => toast.error(e.message),
  });
  return (
    <FormDialog
      title={t.people.newAccount}
      hint={t.people.newAccountHint}
      action={t.common.add}
      ready={/^\S+@\S+\.\S+$/.test(email.trim()) && name.trim() !== "" && password.length >= PASSWORD_MIN && org.known}
      pending={create.isPending}
      onClose={onClose}
      onConfirm={() => create.mutate({ email: email.trim(), name: name.trim(), password, role, orgId: org.owner ?? undefined })}
    >
      <div className="space-y-1.5">
        <Label htmlFor="account-email">{t.auth.email}</Label>
        <Input id="account-email" type="email" autoComplete="off" value={email} onChange={(e) => setEmail(e.target.value)} />
      </div>
      <div className="space-y-1.5">
        <Label htmlFor="account-name">{t.admin.fullName}</Label>
        <Input id="account-name" autoComplete="off" value={name} onChange={(e) => setName(e.target.value)} />
      </div>
      <OwnerField id="person-org" choice={org} />
      <RoleField value={role} onChange={setRole} />
      <TemporaryPasswordField value={password} onChange={setPassword} />
    </FormDialog>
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
    <FormDialog
      title={`${t.people.giveTemporary}: ${person.name}`}
      hint={t.people.giveTemporaryHint}
      action={t.common.save}
      ready={password.length >= PASSWORD_MIN}
      pending={reset.isPending}
      onClose={onClose}
      onConfirm={() => reset.mutate({ userId: person.id, password })}
    >
      <TemporaryPasswordField value={password} onChange={setPassword} />
    </FormDialog>
  );
}

export function AddToOrgDialog({ person, onClose }: { person: Person; onClose: () => void }) {
  const { t } = useI18n();
  const utils = trpc.useUtils();
  const org = useOwner({ everybody: false });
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
    <FormDialog
      title={`${t.people.addToOrg}: ${person.name}`}
      action={t.common.add}
      ready={org.owner != null}
      pending={add.isPending}
      onClose={onClose}
      onConfirm={() => org.owner != null && add.mutate({ userId: person.id, orgId: org.owner, role })}
    >
      <OwnerField id="person-org" choice={org} except={person.memberships.map((m) => m.orgId)} />
      <RoleField value={role} onChange={setRole} />
    </FormDialog>
  );
}
