import { useMutation } from "@tanstack/react-query";
import type { QueryKey } from "@tanstack/react-query";
import { useState } from "react";
import type { ReactNode } from "react";
import {
  AlertDialog,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "#/components/ui/alert-dialog.tsx";
import { Button } from "#/components/ui/button.tsx";

/**
 * Asks before something that cannot be undone: deleting, revoking, rolling back, discarding a draft. Open while
 * `value` is set, and about it: for a destructive action on an entity that is a search parameter of the page
 * (`?delete=<id>`, opened and closed with `useSearchDialogs`, so Back cancels), otherwise component state.
 *
 * Confirming runs `onConfirm`; a promise keeps the dialog open, its button pending, until it settles: on success the
 * dialog closes (`onClose`, or `onDone` when the page has to go elsewhere, e.g. away from what was deleted), on
 * failure it stays open and the error shows in a toast, so the user can retry or cancel. Like `RouteDialog`, it keeps showing the last value
 * while it closes.
 */
export function ConfirmDialog<A, B = void>({
  value,
  onClose,
  title,
  description,
  confirmLabel,
  pendingLabel,
  errorTitle,
  destructive = true,
  onConfirm,
  onDone,
  invalidates,
}: {
  readonly value: A | undefined;
  readonly onClose: () => void;
  /** What to do once confirmed, instead of `onClose`. */
  readonly onDone?: ((value: A) => void) | undefined;
  readonly title: (value: A) => ReactNode;
  readonly description?: ((value: A) => ReactNode) | undefined;
  readonly confirmLabel: string;
  readonly pendingLabel?: string | undefined;
  /** What failed, as in "Could not delete …"; the toast tells why under it. */
  readonly errorTitle?: ((value: A) => string) | undefined;
  readonly destructive?: boolean | undefined;
  readonly onConfirm: (value: A) => Promise<B> | void;
  /** The queries that change once confirmed; refreshed before the dialog closes. */
  readonly invalidates?: ReadonlyArray<QueryKey> | undefined;
}) {
  const [kept, setKept] = useState<A | undefined>(value);
  const confirm = useMutation({
    mutationFn: (current: A): Promise<B | void> => Promise.resolve(onConfirm(current)),
    meta: { error: { title: errorTitle ?? ((): string => "That did not work") }, invalidates },
    onSuccess: (_, current) => (onDone === undefined ? onClose() : onDone(current)),
  });
  // Adjusting state while rendering, as `RouteDialog` does. Opening starts without the last one's error; a refetch
  // that only renews the value (the same entity) keeps what is going on.
  if (value !== undefined && !Object.is(value, kept)) {
    if (kept === undefined) {
      confirm.reset();
    }
    setKept(value);
  }
  const shown = value ?? kept;
  return (
    <AlertDialog
      open={value !== undefined}
      onOpenChange={(open) => {
        if (!open && !confirm.isPending) {
          onClose();
        }
      }}
      onOpenChangeComplete={(open) => {
        if (!open) {
          setKept(undefined);
          confirm.reset();
        }
      }}
    >
      <AlertDialogContent>
        {shown === undefined ? null : (
          <>
            <AlertDialogHeader>
              <AlertDialogTitle>{title(shown)}</AlertDialogTitle>
              {description === undefined ? null : <AlertDialogDescription>{description(shown)}</AlertDialogDescription>}
            </AlertDialogHeader>
            <AlertDialogFooter>
              <AlertDialogCancel disabled={confirm.isPending} />
              <Button
                variant={destructive ? "destructive" : "default"}
                disabled={confirm.isPending}
                onClick={() => confirm.mutate(shown)}
              >
                {confirm.isPending && pendingLabel !== undefined ? pendingLabel : confirmLabel}
              </Button>
            </AlertDialogFooter>
          </>
        )}
      </AlertDialogContent>
    </AlertDialog>
  );
}
