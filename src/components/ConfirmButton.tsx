// §8: destructive actions used window.confirm, which is unstyled, untranslated
// and blocks the whole tab. AlertDialog was already in the component library.
import type { ReactNode } from "react";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
  AlertDialogTrigger,
} from "@/components/ui/alert-dialog";
import { Button } from "@/components/ui/button";
import { useI18n } from "@/i18n";
import { isStillRunning } from "@/lib/errors";
import { Loader2, Trash2 } from "lucide-react";

export function ConfirmButton({
  title,
  description,
  onConfirm,
  children,
  disabled,
  pending,
  confirmLabel,
}: {
  title: string;
  description?: string;
  onConfirm: () => void;
  /** Custom trigger content; defaults to a small destructive icon button. */
  children?: ReactNode;
  disabled?: boolean;
  /** Working on it: deleting a device first brings it to rest, over the network. */
  pending?: boolean;
  confirmLabel?: string;
}) {
  const { t } = useI18n();
  return (
    <AlertDialog>
      <AlertDialogTrigger asChild>
        {children ?? (
          <Button variant="ghost" size="sm" disabled={disabled || pending} aria-label={title}>
            {pending ? <Loader2 className="h-4 w-4 animate-spin" /> : <Trash2 className="h-4 w-4 text-red-600" />}
          </Button>
        )}
      </AlertDialogTrigger>
      <AlertDialogContent>
        <AlertDialogHeader>
          <AlertDialogTitle>{title}</AlertDialogTitle>
          {description ? <AlertDialogDescription>{description}</AlertDialogDescription> : null}
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogCancel>{t.common.cancel}</AlertDialogCancel>
          <AlertDialogAction
            className="bg-red-600 hover:bg-red-700"
            onClick={onConfirm}
          >
            {confirmLabel ?? t.common.delete}
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}

/**
 * The second question, asked only when a deletion or a change was refused
 * because a device did not confirm that it is at rest: is it really off, or
 * still running?
 */
export function ConfirmStillRunning({
  error,
  change = false,
  onConfirm,
  onClose,
}: {
  error: { message: string; data?: { code?: string } | null } | null;
  /** Something about the device is changed; it is not deleted. */
  change?: boolean;
  onConfirm: () => void;
  onClose: () => void;
}) {
  const { t } = useI18n();
  const open = isStillRunning(error);
  return (
    <AlertDialog open={open} onOpenChange={(o) => !o && onClose()}>
      <AlertDialogContent>
        <AlertDialogHeader>
          <AlertDialogTitle>{t.common.stillRunningTitle}</AlertDialogTitle>
          <AlertDialogDescription asChild>
            <div className="space-y-2">
              <p>{change ? t.common.stillRunningChangeHint : t.common.stillRunningHint}</p>
              <p className="rounded bg-muted p-2 text-xs break-words">{open && error?.message}</p>
            </div>
          </AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogCancel>{t.common.cancel}</AlertDialogCancel>
          <AlertDialogAction className="bg-red-600 hover:bg-red-700" onClick={onConfirm}>
            {change ? t.common.changeAnyway : t.common.deleteAnyway}
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}
