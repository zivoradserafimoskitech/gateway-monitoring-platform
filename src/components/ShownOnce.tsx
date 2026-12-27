// A secret that is shown this one time: the server keeps no copy to show again,
// or does not hand it out.
import { useI18n } from "@/i18n";
import { CopyButton } from "@/components/CopyButton";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";

export function ShownOnce({ title, hint, secret, onClose }: { title: string; hint?: string; secret: string; onClose: () => void }) {
  const { t } = useI18n();
  return (
    <Dialog open>
      <DialogContent showCloseButton={false}>
        <DialogHeader>
          <DialogTitle>{title}</DialogTitle>
          <DialogDescription className="font-medium text-amber-700 dark:text-amber-400">{t.common.shownOnce}</DialogDescription>
        </DialogHeader>
        <div className="flex items-center gap-2">
          <code className="flex-1 rounded bg-muted px-2 py-1 font-mono text-xs break-all">{secret}</code>
          <CopyButton text={secret} />
        </div>
        {hint ? <p className="text-xs break-words text-muted-foreground">{hint}</p> : null}
        <DialogFooter>
          <Button onClick={onClose}>{t.common.haveSavedIt}</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
