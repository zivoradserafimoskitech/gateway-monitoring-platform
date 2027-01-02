// Some fields and one button that does it; Enter does the same. Without the
// button it only shows them.
import type { ReactNode } from "react";
import { Loader2 } from "lucide-react";
import { useI18n } from "@/i18n";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";

export function FormDialog({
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
  action?: string;
  destructive?: boolean;
  /** Everything that is needed has been filled in. */
  ready?: boolean;
  pending?: boolean;
  onClose: () => void;
  onConfirm?: () => void;
}) {
  const { t } = useI18n();
  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogContent className="max-h-[90vh] overflow-y-auto">
        <form
          className="min-w-0 space-y-4"
          onSubmit={(e) => {
            e.preventDefault();
            if (action && ready && !pending) onConfirm?.();
          }}
        >
          <DialogHeader>
            <DialogTitle>{title}</DialogTitle>
            {hint ? <DialogDescription>{hint}</DialogDescription> : null}
          </DialogHeader>
          {children}
          <DialogFooter>
            <Button type="button" variant="outline" onClick={onClose}>
              {action ? t.common.cancel : t.common.close}
            </Button>
            {action ? (
              <Button type="submit" variant={destructive ? "destructive" : "default"} disabled={!ready || pending}>
                {pending ? <Loader2 className="h-4 w-4 animate-spin" /> : null}
                {action}
              </Button>
            ) : null}
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
