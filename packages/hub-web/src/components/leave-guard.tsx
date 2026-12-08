import { useBlocker } from "@tanstack/react-router";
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

/**
 * Asks before leaving a page with unsaved work for another page (`blocking`; moving within the page, such as another
 * file, never asks). `beforeUnload` says whether closing the tab should ask too. `actions` render the ways to leave,
 * each calling `leave`; the cancel button stays.
 */
export function LeaveGuard({
  blocking,
  beforeUnload = blocking,
  title,
  description,
  stayLabel,
  actions,
}: {
  readonly blocking: () => boolean;
  readonly beforeUnload?: (() => boolean) | undefined;
  readonly title: string;
  readonly description: ReactNode;
  readonly stayLabel: string;
  readonly actions: (leave: () => void) => ReactNode;
}) {
  const blocker = useBlocker({
    shouldBlockFn: ({ current, next }) => blocking() && current.pathname !== next.pathname,
    enableBeforeUnload: beforeUnload,
    withResolver: true,
  });
  return (
    <AlertDialog open={blocker.status === "blocked"} onOpenChange={(open) => (open ? undefined : blocker.reset?.())}>
      <AlertDialogContent>
        <AlertDialogHeader>
          <AlertDialogTitle>{title}</AlertDialogTitle>
          <AlertDialogDescription>{description}</AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogCancel>{stayLabel}</AlertDialogCancel>
          {actions(() => blocker.proceed?.())}
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}
