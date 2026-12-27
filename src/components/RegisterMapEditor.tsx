// The registers of a device profile, and where each reading comes from.
import { useState } from "react";
import { toast } from "sonner";
import { trpc, type Outputs } from "@/providers/trpc";
import { useAccess } from "@/hooks/use-access";
import { useI18n } from "@/i18n";
import { isStillRunning } from "@/lib/errors";
import { readNumber, readWhole } from "@/lib/number";
import { ConfirmStillRunning } from "@/components/ConfirmButton";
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
import { Input } from "@/components/ui/input";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { Loader2, Save } from "lucide-react";
import type { RegisterDef } from "@contracts/modbus";
import { changedReadings } from "@contracts/profiles";

/** A register as it is being typed. */
interface Draft {
  def: RegisterDef;
  address: string;
  scale: string;
}

const drafts = (map: RegisterDef[]): Draft[] => map.map((def) => ({ def, address: String(def.address), scale: String(def.scale) }));

function finished({ def, address, scale }: Draft): RegisterDef | null {
  const [a, s] = [readWhole(address, 0, 65535), readNumber(scale)];
  return a === null || Number.isNaN(s) || s === 0 ? null : { ...def, address: a, scale: s };
}

export function RegisterMapEditor({ profile, onCopy }: { profile: Outputs["profiles"]["list"][number]; onCopy: () => void }) {
  const { t } = useI18n();
  const s = t.settings;
  const { canConfigure } = useAccess();
  const mayChange = canConfigure && profile.mayChange;
  const utils = trpc.useUtils();
  const initial = (profile.registerMap ?? []) as RegisterDef[];
  const [rows, setRows] = useState(() => drafts(initial));
  // Start again when the profile was changed: adjusted during render, as an
  // effect would first draw what is no longer true.
  const [known, setKnown] = useState(initial);
  if (initial !== known) {
    setKnown(initial);
    setRows(drafts(initial));
  }

  const save = trpc.profiles.updateMap.useMutation({
    onSuccess: () => {
      void utils.profiles.list.invalidate();
      toast.success(s.mapSaved);
    },
    onError: (e) => !isStillRunning(e) && toast.error(e.message),
  });

  const map = rows.map(finished);
  const complete = map.every((d): d is RegisterDef => d !== null);
  const unchanged = complete && JSON.stringify(map) === JSON.stringify(initial);
  // What automatic control goes by would be read in another way.
  const [asking, setAsking] = useState(false);
  const decisive = complete ? changedReadings(initial, map) : [];
  const again = profile.verificationStatus !== "draft" && Object.keys(profile.controllable ?? {}).length > 0 && decisive.length > 0;
  const send = () => complete && save.mutate({ id: profile.id, registerMap: map });
  const patch = (idx: number, part: Partial<Draft>) => setRows((r) => r.map((row, i) => (i === idx ? { ...row, ...part } : row)));

  return (
    <div className="space-y-3">
      {canConfigure && !profile.mayChange && (
        <div className="flex flex-wrap items-center justify-between gap-2 rounded-md border bg-background p-2 text-sm">
          <span className="text-muted-foreground">{s.sharedHint}</span>
          <Button size="sm" variant="outline" onClick={onCopy}>
            {s.copyProfile}
          </Button>
        </div>
      )}
      {mayChange && (
        <div className="flex justify-end">
          <Button size="sm" className="gap-2" disabled={save.isPending || !complete || unchanged} onClick={() => (again ? setAsking(true) : send())}>
            {save.isPending ? <Loader2 className="h-4 w-4 animate-spin" /> : <Save className="h-4 w-4" />} {s.saveMap}
          </Button>
        </div>
      )}
      <Table>
        <TableHeader>
          <TableRow>
            <TableHead>{s.field}</TableHead>
            <TableHead className="w-28">{s.register}</TableHead>
            <TableHead className="w-24">{s.functionCode}</TableHead>
            <TableHead className="w-32">{s.type}</TableHead>
            <TableHead className="w-28">{s.scale}</TableHead>
            <TableHead className="w-20">{s.unit}</TableHead>
          </TableRow>
        </TableHeader>
        <TableBody>
          {rows.map(({ def, address, scale }, i) => (
            <TableRow key={def.key}>
              <TableCell className="text-sm">
                {def.label} <span className="ml-1 font-mono text-xs text-muted-foreground">({def.key})</span>
              </TableCell>
              <TableCell>
                <Input
                  inputMode="numeric"
                  className="h-8 font-mono"
                  disabled={!mayChange}
                  aria-label={`${s.register}: ${def.key}`}
                  aria-invalid={readWhole(address, 0, 65535) === null}
                  value={address}
                  onChange={(e) => patch(i, { address: e.target.value })}
                />
              </TableCell>
              <TableCell>
                <Select
                  disabled={!mayChange}
                  value={String(def.functionCode)}
                  onValueChange={(v) => patch(i, { def: { ...def, functionCode: Number(v) as 3 | 4 } })}
                >
                  <SelectTrigger className="h-8" aria-label={`${s.functionCode}: ${def.key}`}>
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="4">04</SelectItem>
                    <SelectItem value="3">03</SelectItem>
                  </SelectContent>
                </Select>
              </TableCell>
              <TableCell>
                <Select disabled={!mayChange} value={def.type} onValueChange={(v) => patch(i, { def: { ...def, type: v as RegisterDef["type"] } })}>
                  <SelectTrigger className="h-8" aria-label={`${s.type}: ${def.key}`}>
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    {(["float32", "u32", "i32", "u16", "i16"] as const).map((tp) => (
                      <SelectItem key={tp} value={tp}>
                        {tp}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </TableCell>
              <TableCell>
                <Input
                  inputMode="decimal"
                  className="h-8 font-mono"
                  disabled={!mayChange}
                  aria-label={`${s.scale}: ${def.key}`}
                  aria-invalid={!(Math.abs(readNumber(scale)) > 0)}
                  value={scale}
                  onChange={(e) => patch(i, { scale: e.target.value })}
                />
              </TableCell>
              <TableCell className="text-sm text-muted-foreground">{def.unit}</TableCell>
            </TableRow>
          ))}
        </TableBody>
      </Table>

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
            <AlertDialogAction onClick={send}>{s.saveMap}</AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
      <ConfirmStillRunning
        change
        error={save.error}
        onClose={save.reset}
        onConfirm={() => save.variables && save.mutate({ ...save.variables, force: true })}
      />
    </div>
  );
}
