// What the devices of a profile say: their registers, what is worked out from
// them, and what the numbers of states mean. Changes are collected, and saved
// together.
import { useMemo, useState, type ReactNode } from "react";
import { toast } from "sonner";
import { Eye, Library, Loader2, Pencil, Plus, Save, Trash2 } from "lucide-react";
import { trpc, type Outputs } from "@/providers/trpc";
import { useAccess } from "@/hooks/use-access";
import { useI18n } from "@/i18n";
import { inLanguageOfPage } from "@/i18n/server-messages";
import { isStillRunning } from "@/lib/errors";
import { ConfirmButton, ConfirmStillRunning } from "@/components/ConfirmButton";
import { EmptyRow } from "@/components/shared";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { Button } from "@/components/ui/button";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { FormulaError } from "@contracts/formula";
import type { RegisterDef } from "@contracts/modbus";
import { changedReadings, checkReads, ProfileError, type DerivedDef, type Reads } from "@contracts/profiles";
import { QuantityDialog } from "./QuantityDialog";

/** What is wrong with the whole, if anything is: a register is gone that a
 *  formula needs. */
function problemOf(reads: Reads): string {
  try {
    checkReads(reads);
    return "";
  } catch (err) {
    if (err instanceof ProfileError || err instanceof FormulaError) return inLanguageOfPage(err.message);
    throw err;
  }
}

const limits = ({ min, max }: { min?: number; max?: number }): string => (min === undefined && max === undefined ? "" : `${min ?? "−∞"} … ${max ?? "+∞"}`);

export function RegisterMapEditor({ profile, onCopy }: { profile: Outputs["profiles"]["list"][number]; onCopy: () => void }) {
  const { t } = useI18n();
  const s = t.settings;
  const { canConfigure } = useAccess();
  const mayChange = canConfigure && profile.mayChange;
  const utils = trpc.useUtils();

  const { registerMap, derived, states } = profile;
  const stored = useMemo<Reads>(() => ({ registerMap, derived, states }), [registerMap, derived, states]);
  const [reads, setReads] = useState(stored);
  // Start again when the profile was changed: adjusted during render, as an
  // effect would first draw what is no longer true.
  const [known, setKnown] = useState(stored);
  if (stored !== known) {
    setKnown(stored);
    setReads(stored);
  }
  const [open, setOpen] = useState<{ formula: boolean; def?: RegisterDef | DerivedDef } | null>(null);

  const done = (message: string) => ({
    onSuccess: () => {
      void utils.profiles.list.invalidate();
      void utils.meters.quantities.invalidate();
      toast.success(message);
    },
    onError: (e: { message: string; data?: { code?: string } | null }) => void (!isStillRunning(e) && toast.error(e.message)),
  });
  const save = trpc.profiles.updateMap.useMutation(done(s.mapSaved));
  const take = trpc.profiles.takeFromLibrary.useMutation(done(s.mapSaved));

  const changed = (part: keyof Reads): boolean => JSON.stringify(reads[part]) !== JSON.stringify(stored[part]);
  const unchanged = !changed("registerMap") && !changed("derived") && !changed("states");
  const problem = unchanged ? "" : problemOf(reads);
  // What automatic control goes by would be read in another way.
  const [asking, setAsking] = useState(false);
  const decisive = problem ? [] : changedReadings(stored, reads);
  const again = profile.verificationStatus !== "draft" && Object.keys(profile.controllable ?? {}).length > 0 && decisive.length > 0;
  const send = () =>
    save.mutate({
      id: profile.id,
      registerMap: reads.registerMap,
      ...(changed("derived") ? { derived: reads.derived } : {}),
      ...(changed("states") ? { states: reads.states } : {}),
    });
  const remove = (key: string) =>
    setReads((now) => ({
      registerMap: now.registerMap.filter((d) => d.key !== key),
      derived: now.derived.filter((d) => d.key !== key),
      states: Object.fromEntries(Object.entries(now.states).filter(([k]) => k !== key)),
    }));

  const row = (def: RegisterDef | DerivedDef, cells: ReactNode) => (
    <TableRow key={def.key}>
      <TableCell className="text-sm">
        <button type="button" className="text-left hover:underline" onClick={() => setOpen({ formula: "formula" in def, def })}>
          {def.label} <span className="ml-1 font-mono text-xs text-muted-foreground">({def.key})</span>
        </button>
        {reads.states[def.key] && <span className="ml-2 text-xs text-muted-foreground">{s.isState}</span>}
        {"helper" in def && def.helper && <span className="ml-2 text-xs text-muted-foreground">{s.isHelper}</span>}
      </TableCell>
      {cells}
      <TableCell className="text-sm">{def.unit}</TableCell>
      <TableCell className="whitespace-nowrap font-mono text-xs text-muted-foreground">{limits(def)}</TableCell>
      <TableCell className="whitespace-nowrap text-right">
        <Button variant="ghost" size="sm" aria-label={`${mayChange ? t.common.edit : s.look}: ${def.key}`} onClick={() => setOpen({ formula: "formula" in def, def })}>
          {mayChange ? <Pencil className="h-4 w-4" /> : <Eye className="h-4 w-4" />}
        </Button>
        {mayChange && (
          <Button variant="ghost" size="sm" aria-label={`${t.common.delete}: ${def.key}`} onClick={() => remove(def.key)}>
            <Trash2 className="h-4 w-4 text-red-600" />
          </Button>
        )}
      </TableCell>
    </TableRow>
  );

  return (
    <div className="space-y-4">
      {(profile.notes || profile.sourceDocument) && (
        <div className="max-w-4xl space-y-1 text-xs text-muted-foreground">
          {profile.sourceDocument && (
            <p>
              {s.sourceDocument}: {profile.sourceDocument}
            </p>
          )}
          {profile.notes && <p>{profile.notes}</p>}
        </div>
      )}
      {profile.library && (
        <div className="flex flex-wrap items-center justify-between gap-2 rounded-md border bg-background p-2 text-sm">
          <span>
            {profile.library.outdated ? s.libraryNewer : s.libraryDiffers} <span className="text-muted-foreground">({profile.library.label})</span>
          </span>
          {mayChange && (
            <ConfirmButton title={`${s.takeFromLibrary}?`} description={s.takeHint} confirmLabel={s.takeFromLibrary} onConfirm={() => take.mutate({ id: profile.id })}>
              <Button size="sm" variant="outline" className="gap-2" disabled={take.isPending}>
                {take.isPending ? <Loader2 className="h-4 w-4 animate-spin" /> : <Library className="h-4 w-4" />} {s.takeFromLibrary}
              </Button>
            </ConfirmButton>
          )}
        </div>
      )}
      {canConfigure && !profile.mayChange && (
        <div className="flex flex-wrap items-center justify-between gap-2 rounded-md border bg-background p-2 text-sm">
          <span className="text-muted-foreground">{s.sharedHint}</span>
          <Button size="sm" variant="outline" onClick={onCopy}>
            {s.copyProfile}
          </Button>
        </div>
      )}
      {mayChange && !unchanged && (
        <div className="sticky top-2 z-10 flex flex-wrap items-center justify-between gap-2 rounded-md border bg-background p-2 text-sm shadow-sm">
          {problem ? (
            <span role="alert" className="text-red-600 dark:text-red-400">
              {problem}
            </span>
          ) : (
            <span>{s.unsaved}</span>
          )}
          <span className="flex gap-2">
            <Button size="sm" variant="outline" disabled={save.isPending} onClick={() => setReads(stored)}>
              {s.discard}
            </Button>
            <Button size="sm" className="gap-2" disabled={save.isPending || problem !== ""} onClick={() => (again ? setAsking(true) : send())}>
              {save.isPending ? <Loader2 className="h-4 w-4 animate-spin" /> : <Save className="h-4 w-4" />} {t.common.save}
            </Button>
          </span>
        </div>
      )}

      <section className="space-y-2">
        <div className="flex items-center justify-between gap-2">
          <h3 className="text-sm font-semibold">{s.registers}</h3>
          {mayChange && (
            <Button size="sm" variant="outline" className="gap-2" onClick={() => setOpen({ formula: false })}>
              <Plus className="h-4 w-4" /> {s.addRegister}
            </Button>
          )}
        </div>
        <Table>
          <TableHeader>
            <TableRow>
              <TableHead>{s.quantity}</TableHead>
              <TableHead>{s.register}</TableHead>
              <TableHead>{s.functionCode}</TableHead>
              <TableHead>{s.type}</TableHead>
              <TableHead>{s.scale}</TableHead>
              <TableHead>{s.unit}</TableHead>
              <TableHead>{s.limits}</TableHead>
              <TableHead />
            </TableRow>
          </TableHeader>
          <TableBody>
            {reads.registerMap.map((def) =>
              row(
                def,
                <>
                  <TableCell className="font-mono text-sm">{def.noAddress ? <span className="font-sans text-amber-700 dark:text-amber-400">{s.addressUnknown}</span> : def.address}</TableCell>
                  <TableCell className="font-mono text-sm">{String(def.functionCode).padStart(2, "0")}</TableCell>
                  <TableCell className="whitespace-nowrap font-mono text-sm">
                    {def.type}
                    {def.wordSwap && " CDAB"}
                  </TableCell>
                  <TableCell className="whitespace-nowrap font-mono text-sm">
                    × {def.scale}
                    {def.offset ? ` ${def.offset < 0 ? "−" : "+"} ${Math.abs(def.offset)}` : ""}
                  </TableCell>
                </>,
              ),
            )}
          </TableBody>
        </Table>
      </section>

      <section className="space-y-2">
        <div className="flex items-center justify-between gap-2">
          <div>
            <h3 className="text-sm font-semibold">{s.workedOut}</h3>
            <p className="text-xs text-muted-foreground">{s.workedOutHint}</p>
          </div>
          {mayChange && (
            <Button size="sm" variant="outline" className="gap-2" onClick={() => setOpen({ formula: true })}>
              <Plus className="h-4 w-4" /> {s.addFormula}
            </Button>
          )}
        </div>
        <Table>
          <TableHeader>
            <TableRow>
              <TableHead>{s.quantity}</TableHead>
              <TableHead>{s.formula}</TableHead>
              <TableHead>{s.unit}</TableHead>
              <TableHead>{s.limits}</TableHead>
              <TableHead />
            </TableRow>
          </TableHeader>
          <TableBody>
            {reads.derived.map((def) => row(def, <TableCell className="min-w-64 font-mono text-xs">{def.formula}</TableCell>))}
            {reads.derived.length === 0 && <EmptyRow columns={5}>{s.nothingWorkedOut}</EmptyRow>}
          </TableBody>
        </Table>
      </section>

      {open && (
        <QuantityDialog
          formula={open.formula}
          def={open.def}
          reads={reads}
          onClose={() => setOpen(null)}
          onDone={
            mayChange
              ? (now) => {
                  setReads(now);
                  setOpen(null);
                }
              : undefined
          }
        />
      )}
      <AlertDialog open={asking} onOpenChange={setAsking}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>{s.againTitle}</AlertDialogTitle>
            <AlertDialogDescription asChild>
              <div className="space-y-2">
                <p>
                  {s.againHint} <span className="font-mono text-xs">{decisive.join(", ")}</span>
                </p>
                <p>{s.againBetter}</p>
              </div>
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>{t.common.cancel}</AlertDialogCancel>
            <Button
              variant="outline"
              onClick={() => {
                setAsking(false);
                onCopy();
              }}
            >
              {s.copyProfile}
            </Button>
            <AlertDialogAction onClick={send}>{t.common.save}</AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
      <ConfirmStillRunning
        change
        error={save.error}
        onClose={save.reset}
        onConfirm={() => save.variables && save.mutate({ ...save.variables, force: true })}
      />
      <ConfirmStillRunning
        change
        error={take.error}
        onClose={take.reset}
        onConfirm={() => take.variables && take.mutate({ ...take.variables, force: true })}
      />
    </div>
  );
}
