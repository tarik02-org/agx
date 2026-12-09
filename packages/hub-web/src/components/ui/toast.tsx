import { Toast } from "@base-ui/react/toast";
import { CircleAlert, CircleCheck, X } from "lucide-react";
import type { ReactNode } from "react";
import { cn } from "#/lib/utils.ts";

/** What a toast shows besides its title and description. */
interface ToastData {
  readonly tone?: "success" | "error";
}

/** Shows toasts from anywhere, also outside React: `toasts.add({ title, description, data: { tone } })`. */
export const toasts = Toast.createToastManager<ToastData>();

/** Where toasts show: the bottom right corner, newest at the bottom. Render once, at the root. */
export function Toaster({ children }: { readonly children?: ReactNode }) {
  return (
    <Toast.Provider toastManager={toasts} timeout={6000}>
      {children}
      <Toast.Portal>
        {/* Above dialogs and their backdrop (z-50): a failure inside a dialog is reported while it stays open. */}
        <Toast.Viewport className="fixed right-4 bottom-4 z-100 flex w-[min(24rem,calc(100vw-2rem))] flex-col gap-2 outline-none">
          <Toasts />
        </Toast.Viewport>
      </Toast.Portal>
    </Toast.Provider>
  );
}

function Toasts() {
  const { toasts: shown } = Toast.useToastManager<ToastData>();
  return shown.map((toast) => (
    <Toast.Root
      key={toast.id}
      toast={toast}
      className={cn(
        "grid grid-cols-[auto_1fr_auto] items-start gap-x-2 rounded-lg border bg-popover p-3 text-sm text-popover-foreground shadow-lg",
        "transition-[opacity,translate] duration-200 data-[ending-style]:translate-y-2 data-[ending-style]:opacity-0 data-[starting-style]:translate-y-2 data-[starting-style]:opacity-0",
      )}
    >
      {toast.data?.tone === "error" ? (
        <CircleAlert className="mt-0.5 size-4 text-destructive" />
      ) : (
        <CircleCheck className="mt-0.5 size-4 text-emerald-600 dark:text-emerald-400" />
      )}
      <div className="grid min-w-0 gap-0.5">
        <Toast.Title className="font-medium" />
        <Toast.Description className="text-muted-foreground" />
      </div>
      <Toast.Close aria-label="Dismiss" className="rounded-sm text-muted-foreground hover:text-foreground">
        <X className="size-4" />
      </Toast.Close>
    </Toast.Root>
  ));
}
