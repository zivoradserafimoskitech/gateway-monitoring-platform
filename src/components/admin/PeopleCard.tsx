// The people of the organisation: who belongs to it, as what, and how they get
// in. One list for what used to be two — "users" and "members" showed the same
// people with roles that could differ, and only one of them counted.
//
// A platform administrator looking at everything sees all accounts, each with
// the organisations it belongs to.
import { useState } from "react";
import { MoreHorizontal, Send, UserPlus } from "lucide-react";
import { toast } from "sonner";
import { trpc, type Outputs } from "@/providers/trpc";
import { useAccess } from "@/hooks/use-access";
import { useI18n } from "@/i18n";
import { fmtTime } from "@/components/shared";
import { RoleSelect } from "@/components/RoleSelect";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { Input } from "@/components/ui/input";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { AddToOrgDialog, ConfirmDialog, InviteDialog, NewAccountDialog, TemporaryPasswordDialog } from "./people-dialogs";
import { InvitationsTable } from "./InvitationsTable";

type Person = Outputs["people"]["list"][number];
type Membership = Person["memberships"][number];
type Question =
  | { ask: "invite" | "account" }
  | { ask: "password" | "mfa" | "disable" | "platform" | "add"; person: Person }
  | { ask: "remove"; person: Person; from: Membership };

export function PeopleCard() {
  const { t } = useI18n();
  const { user: me, isAdmin, wholePlatform } = useAccess();
  const utils = trpc.useUtils();
  const people = trpc.people.list.useQuery(undefined, { enabled: isAdmin });
  const [search, setSearch] = useState("");
  const [question, setQuestion] = useState<Question | null>(null);
  const close = () => setQuestion(null);

  const done = (text: string) => () => {
    void utils.people.invalidate();
    void utils.orgs.list.invalidate();
    close();
    toast.success(text);
  };
  const failed = { onError: (e: { message: string }) => void toast.error(e.message) };
  const setRole = trpc.people.setRole.useMutation({ ...failed, onSuccess: done(t.people.roleSaved) });
  const remove = trpc.people.remove.useMutation({ ...failed, onSuccess: done(t.people.removed) });
  const setDisabled = trpc.people.setDisabled.useMutation({ ...failed, onSuccess: done(t.common.saved) });
  const resetMfa = trpc.people.resetMfa.useMutation({ ...failed, onSuccess: done(t.people.mfaReset) });
  const setPlatformAdmin = trpc.people.setPlatformAdmin.useMutation({ ...failed, onSuccess: done(t.common.saved) });

  if (!isAdmin) return null;
  const needle = search.trim().toLowerCase();
  const rows = (people.data ?? []).filter((p) =>
    [p.name, p.email, ...p.memberships.map((m) => m.orgName)].some((s) => s.toLowerCase().includes(needle)),
  );
  // Somebody else's account: only its owner or the platform decides about it.
  const mayChangeRole = (p: Person) => wholePlatform || me?.platformAdmin || !p.platformAdmin;

  return (
    <Card>
      <CardHeader className="flex flex-row flex-wrap items-start justify-between gap-3">
        <div className="space-y-1.5">
          <CardTitle>{t.people.title}</CardTitle>
          <CardDescription>{wholePlatform ? t.people.hintPlatform : t.people.hint}</CardDescription>
        </div>
        <div className="flex flex-wrap gap-2">
          <Button size="sm" variant="outline" onClick={() => setQuestion({ ask: "account" })}>
            <UserPlus className="h-4 w-4" /> {t.people.newAccount}
          </Button>
          <Button size="sm" onClick={() => setQuestion({ ask: "invite" })}>
            <Send className="h-4 w-4" /> {t.people.invite}
          </Button>
        </div>
      </CardHeader>
      <CardContent className="space-y-6">
        {(people.data?.length ?? 0) > 10 ? (
          <Input className="max-w-xs" placeholder={t.people.search} value={search} onChange={(e) => setSearch(e.target.value)} />
        ) : null}
        <Table>
          <TableHeader>
            <TableRow>
              <TableHead>{t.common.name}</TableHead>
              <TableHead>{t.people.role}</TableHead>
              <TableHead>{t.people.secondStep}</TableHead>
              <TableHead>{t.people.lastSignIn}</TableHead>
              <TableHead />
            </TableRow>
          </TableHeader>
          <TableBody>
            {rows.map((p) => (
              <TableRow key={p.id} className={p.disabled ? "opacity-60" : undefined}>
                <TableCell>
                  <div className="font-medium">
                    {p.name} {p.id === me?.id ? <span className="font-normal text-muted-foreground">({t.people.you})</span> : null}
                  </div>
                  <div className="text-xs text-muted-foreground">{p.email}</div>
                  <div className="mt-1 flex flex-wrap gap-1">
                    {p.platformAdmin ? <Badge>{t.people.platformAdmin}</Badge> : null}
                    {p.disabled ? <Badge variant="destructive">{t.common.disabled}</Badge> : null}
                    {p.mustChangePassword ? <Badge variant="secondary">{t.people.temporaryPassword}</Badge> : null}
                    {!p.hasPassword ? <Badge variant="secondary">{t.people.ssoOnly}</Badge> : null}
                  </div>
                </TableCell>
                <TableCell className="space-y-1">
                  {p.memberships.map((m) => (
                    <div key={m.orgId} className="flex flex-wrap items-center gap-2">
                      {wholePlatform ? <span className="min-w-32 text-sm">{m.orgName}</span> : null}
                      <RoleSelect
                        className="h-8"
                        value={m.role}
                        disabled={!mayChangeRole(p) || setRole.isPending}
                        onChange={(role) => setRole.mutate({ userId: p.id, orgId: m.orgId, role })}
                      />
                      {wholePlatform && p.id !== me?.id ? (
                        <Button size="sm" variant="ghost" onClick={() => setQuestion({ ask: "remove", person: p, from: m })}>
                          {t.people.remove}
                        </Button>
                      ) : null}
                    </div>
                  ))}
                  {p.memberships.length === 0 ? <span className="text-sm text-muted-foreground">{t.people.nowhere}</span> : null}
                </TableCell>
                <TableCell className="text-sm">
                  {p.mfa ? <span className="text-emerald-700 dark:text-emerald-400">{t.people.on}</span> : <span className="text-muted-foreground">{t.people.off}</span>}
                </TableCell>
                <TableCell className="text-sm whitespace-nowrap text-muted-foreground">{p.lastSignInAt ? fmtTime(p.lastSignInAt) : t.common.never}</TableCell>
                <TableCell className="text-right">
                  {p.id !== me?.id ? (
                    <DropdownMenu>
                      <DropdownMenuTrigger asChild>
                        <Button size="icon" variant="ghost" aria-label={`${t.common.actions}: ${p.name}`}>
                          <MoreHorizontal className="h-4 w-4" />
                        </Button>
                      </DropdownMenuTrigger>
                      <DropdownMenuContent align="end" className="max-w-72">
                        {p.managed ? (
                          <>
                            <DropdownMenuItem onClick={() => setQuestion({ ask: "password", person: p })}>{t.people.giveTemporary}</DropdownMenuItem>
                            {p.mfa ? (
                              <DropdownMenuItem onClick={() => setQuestion({ ask: "mfa", person: p })}>{t.people.resetMfa}</DropdownMenuItem>
                            ) : null}
                            <DropdownMenuItem
                              onClick={() =>
                                p.disabled ? setDisabled.mutate({ userId: p.id, disabled: false }) : setQuestion({ ask: "disable", person: p })
                              }
                            >
                              {p.disabled ? t.people.enable : t.people.disable}
                            </DropdownMenuItem>
                          </>
                        ) : (
                          <p className="px-2 py-1.5 text-xs text-muted-foreground">{t.people.notManaged}</p>
                        )}
                        {wholePlatform ? (
                          <>
                            <DropdownMenuSeparator />
                            <DropdownMenuItem onClick={() => setQuestion({ ask: "add", person: p })}>{t.people.addToOrg}</DropdownMenuItem>
                            <DropdownMenuItem onClick={() => setQuestion({ ask: "platform", person: p })}>
                              {p.platformAdmin ? t.people.takePlatform : t.people.givePlatform}
                            </DropdownMenuItem>
                          </>
                        ) : (
                          p.memberships.map((m) => (
                            <DropdownMenuItem key={m.orgId} variant="destructive" onClick={() => setQuestion({ ask: "remove", person: p, from: m })}>
                              {t.people.removeFromOrg}
                            </DropdownMenuItem>
                          ))
                        )}
                      </DropdownMenuContent>
                    </DropdownMenu>
                  ) : null}
                </TableCell>
              </TableRow>
            ))}
            {rows.length === 0 ? (
              <TableRow>
                <TableCell colSpan={5} className="text-sm text-muted-foreground">
                  {people.isPending ? t.common.loading : t.common.noData}
                </TableCell>
              </TableRow>
            ) : null}
          </TableBody>
        </Table>
        <InvitationsTable />
      </CardContent>

      {question?.ask === "invite" ? <InviteDialog onClose={close} /> : null}
      {question?.ask === "account" ? <NewAccountDialog onClose={close} /> : null}
      {question?.ask === "password" ? <TemporaryPasswordDialog person={question.person} onClose={close} /> : null}
      {question?.ask === "add" ? <AddToOrgDialog person={question.person} onClose={close} /> : null}
      {question?.ask === "mfa" ? (
        <ConfirmDialog
          title={`${t.people.resetMfa}: ${question.person.name}`}
          hint={t.people.resetMfaHint}
          action={t.people.resetMfa}
          pending={resetMfa.isPending}
          onClose={close}
          onConfirm={() => resetMfa.mutate({ userId: question.person.id })}
        />
      ) : null}
      {question?.ask === "disable" ? (
        <ConfirmDialog
          title={`${t.people.disable}: ${question.person.name}`}
          hint={t.people.disableHint}
          action={t.people.disable}
          pending={setDisabled.isPending}
          onClose={close}
          onConfirm={() => setDisabled.mutate({ userId: question.person.id, disabled: true })}
        />
      ) : null}
      {question?.ask === "remove" ? (
        <ConfirmDialog
          title={t.people.removeTitle.replace("{name}", question.person.name).replace("{org}", question.from.orgName)}
          hint={t.people.removeHint}
          action={t.people.remove}
          pending={remove.isPending}
          onClose={close}
          onConfirm={() => remove.mutate({ userId: question.person.id, orgId: question.from.orgId })}
        />
      ) : null}
      {question?.ask === "platform" ? (
        <ConfirmDialog
          title={`${question.person.platformAdmin ? t.people.takePlatform : t.people.givePlatform}: ${question.person.name}`}
          hint={question.person.platformAdmin ? t.people.takePlatformHint : t.people.givePlatformHint}
          action={question.person.platformAdmin ? t.people.takePlatform : t.people.givePlatform}
          pending={setPlatformAdmin.isPending}
          onClose={close}
          onConfirm={() => setPlatformAdmin.mutate({ userId: question.person.id, platformAdmin: !question.person.platformAdmin })}
        />
      ) : null}
    </Card>
  );
}
