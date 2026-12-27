// A copy of a device profile: an organisation's own one, or another one in the
// shared library when it is made by a platform administrator. It is the same in
// everything, so the devices that change over to it go on as before.
import { useState } from "react";
import { toast } from "sonner";
import { trpc, type Outputs } from "@/providers/trpc";
import { useAccess } from "@/hooks/use-access";
import { useI18n } from "@/i18n";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Loader2 } from "lucide-react";

export function CopyProfileDialog({
  profile,
  onClose,
  onCopied,
}: {
  profile: Outputs["profiles"]["list"][number];
  onClose: () => void;
  onCopied: (id: number) => void;
}) {
  const { t } = useI18n();
  const s = t.settings;
  const { wholePlatform } = useAccess();
  const utils = trpc.useUtils();
  const devices = (trpc.meters.list.useQuery().data ?? []).filter((m) => m.model === profile.model);
  // Its own copy of a shared profile may be called the same.
  const [name, setName] = useState(profile.own || wholePlatform ? `${profile.name}-2` : profile.name);
  const [chosen, setChosen] = useState<number[]>([]);
  const all = devices.length > 0 && chosen.length === devices.length;

  const copy = trpc.profiles.copy.useMutation({
    onSuccess: ({ id }) => {
      void utils.invalidate();
      toast.success(s.profileCopied);
      onCopied(id);
      onClose();
    },
    onError: (e) => toast.error(e.message),
  });
  const choose = (id: number, on: boolean) => setChosen((ids) => (on ? [...ids, id] : ids.filter((x) => x !== id)));

  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogContent className="max-h-[90vh] overflow-y-auto">
        <DialogHeader>
          <DialogTitle>
            {s.copyProfile}: {profile.name}
          </DialogTitle>
          <DialogDescription>{wholePlatform ? s.copyHintLibrary : s.copyHintOwn}</DialogDescription>
        </DialogHeader>
        <div className="space-y-4">
          <div className="space-y-1.5">
            <Label htmlFor="copy-name">{t.common.name}</Label>
            <Input id="copy-name" value={name} maxLength={100} onChange={(e) => setName(e.target.value)} />
          </div>
          {devices.length > 0 && (
            <div className="space-y-2">
              <p className="text-sm font-medium">{s.copyDevices}</p>
              <p className="text-xs text-muted-foreground">{s.copyDevicesHint}</p>
              <div className="max-h-56 space-y-1.5 overflow-y-auto rounded-md border p-2">
                {devices.length > 1 && (
                  <label className="flex items-center gap-2 border-b pb-1.5 text-sm font-medium">
                    <Checkbox checked={all} onCheckedChange={(v) => setChosen(v === true ? devices.map((m) => m.id) : [])} />
                    {s.copyAllDevices}
                  </label>
                )}
                {devices.map((m) => (
                  <label key={m.id} className="flex items-center gap-2 text-sm">
                    <Checkbox checked={chosen.includes(m.id)} onCheckedChange={(v) => choose(m.id, v === true)} />
                    {m.name}
                    {m.siteName ? <span className="text-xs text-muted-foreground">{m.siteName}</span> : null}
                  </label>
                ))}
              </div>
            </div>
          )}
        </div>
        <DialogFooter>
          <Button variant="outline" onClick={onClose}>
            {t.common.cancel}
          </Button>
          <Button disabled={name.trim() === "" || copy.isPending} onClick={() => copy.mutate({ id: profile.id, name: name.trim(), deviceIds: chosen })}>
            {copy.isPending && <Loader2 className="mr-1 h-4 w-4 animate-spin" />}
            {s.copyConfirm}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
