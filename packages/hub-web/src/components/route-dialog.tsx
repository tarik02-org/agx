import { useNavigate, useRouter, useSearch } from "@tanstack/react-router";
import type * as Schema from "effect/Schema";
import { useState } from "react";
import type { ReactNode } from "react";
import { Dialog, DialogContent } from "#/components/ui/dialog.tsx";

/**
 * A dialog whose open state is a value, normally a search parameter of the page (`?edit=<id>`, `?new=resource`): open
 * while there is one. While it closes, it keeps rendering the last value until Base UI reports the close animation
 * done (`onOpenChangeComplete(false)`), so the content does not vanish mid-animation.
 *
 * `value` must be referentially stable while it means the same thing: an ID from the URL, or query or mutation data.
 */
export function RouteDialog<A>({
  value,
  onClose,
  className,
  children,
}: {
  readonly value: A | undefined;
  readonly onClose: () => void;
  readonly className?: string | undefined;
  readonly children: (value: A) => ReactNode;
}) {
  const [kept, setKept] = useState<A | undefined>(value);
  // Adjusting state while rendering (React's "storing information from previous renders"): the new value shows in the
  // same render that opens the dialog.
  if (value !== undefined && !Object.is(value, kept)) {
    setKept(value);
  }
  const shown = value ?? kept;
  return (
    <Dialog
      open={value !== undefined}
      onOpenChange={(open) => {
        if (!open) {
          onClose();
        }
      }}
      onOpenChangeComplete={(open) => {
        if (!open) {
          setKept(undefined);
        }
      }}
    >
      <DialogContent className={className}>{shown === undefined ? null : children(shown)}</DialogContent>
    </Dialog>
  );
}

/**
 * History entries this tab opened a dialog in, by their index in the session history, with the page's path. By index,
 * not by entry: a dialog may replace its entry (a new item saved and shown, another tab) and closing it still goes back.
 */
const opened = new Map<number, string>();

/**
 * Opening and closing dialogs that live in the URL. `open` runs the navigation that sets the search parameter and
 * remembers the history entry it made; `close` goes back from such an entry (so Back and the close button agree),
 * and from a deep link, where there is nothing to go back to, runs `fallback`: a navigation that drops the parameter
 * and replaces the entry.
 */
function useRouteDialogs() {
  const router = useRouter();
  const current = () => {
    const { state, pathname } = router.history.location;
    // The router keeps an entry's position in its history state under this name.
    // oxlint-disable-next-line no-underscore-dangle
    return { index: state.__TSR_index, pathname };
  };
  return {
    open: (navigation: Promise<void>) =>
      void navigation.then(() => {
        const { index, pathname } = current();
        opened.set(index, pathname);
      }),
    close: (fallback: () => Promise<void>) => {
      const { index, pathname } = current();
      if (opened.get(index) === pathname) {
        opened.delete(index);
        router.history.back();
      } else {
        void fallback();
      }
    },
  };
}

/**
 * The dialogs of a page that open through its search parameters: `schema` holds those parameters (spread into the
 * page's `validateSearch` schema). `value` is what is open; `open` pushes an entry with `patch` (closing the page's
 * other dialogs), `replace` swaps it within the same entry (another tab, the item just saved), `close` goes back, or
 * from a deep link drops the parameters in place.
 */
export function useSearchDialogs<const F extends Schema.Struct.Fields>(schema: Schema.Struct<F>) {
  const navigate = useNavigate();
  const dialogs = useRouteDialogs();
  const names = Object.keys(schema.fields);
  const cleared = Object.fromEntries(names.map((name) => [name, undefined]));
  const search = useSearch({ strict: false });
  // SAFETY: the page's `validateSearch` decodes these parameters with `schema`'s fields.
  const value = search as Partial<Schema.Struct<F>["Type"]>;
  return {
    value,
    open: (patch: Partial<Schema.Struct<F>["Type"]>) =>
      dialogs.open(navigate({ to: ".", search: (prev) => ({ ...prev, ...cleared, ...patch }) })),
    replace: (patch: Partial<Schema.Struct<F>["Type"]>) =>
      void navigate({ to: ".", search: (prev) => ({ ...prev, ...cleared, ...patch }), replace: true }),
    close: () => dialogs.close(() => navigate({ to: ".", search: (prev) => ({ ...prev, ...cleared }), replace: true })),
  };
}
