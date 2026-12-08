/**
 * Every file tree of the app: a skill's files through `@pierre/trees`, one file selected, with changed files marked
 * (added, modified, deleted) like a Git status. An editable tree (`editing`) renames items inline, creates them inline
 * (`FileTreeHandle.create`) and has a context menu on each row: right click, or the row's "…" button.
 */
import type { ContextMenuOpenContext, GitStatus, GitStatusEntry } from "@pierre/trees";
import { FileTree as PierreTree, useFileTree } from "@pierre/trees/react";
import { useTheme } from "next-themes";
import { useEffect, useImperativeHandle, useLayoutEffect, useRef, useState } from "react";
import type { CSSProperties, ReactNode, Ref } from "react";
import { DropdownMenu, DropdownMenuContent } from "#/components/ui/dropdown-menu.tsx";
import { cn } from "#/lib/utils.ts";

/** The tree's look inside its shadow root, from the app's colours and fonts. */
const treeCss = `
  :host {
    --trees-bg-override: transparent;
    --trees-selected-bg-override: color-mix(in oklab, currentColor 12%, transparent);
    --trees-hover-bg-override: color-mix(in oklab, currentColor 7%, transparent);
    --trees-border-color-override: color-mix(in oklab, currentColor 14%, transparent);
    --trees-font-family-override: var(--font-sans);
    --trees-font-size-override: 0.8125rem;
  }
  button[data-type='item'], button[data-type='item']::before { border-radius: 0.375rem; }
`;

/** How many rows the tree shows open: every file and every directory above one. */
const rowsOf = (paths: ReadonlyArray<string>) =>
  paths.length +
  new Set(
    paths.flatMap((path) =>
      path
        .split("/")
        .slice(0, -1)
        .map((_, index, parts) => parts.slice(0, index + 1).join("/")),
    ),
  ).size;

/** How tall the tree is for `count` rows: it virtualizes, so it needs a height. */
const heightOf = (count: number) => `${Math.min(Math.max(count, 1) * 24 + 16, 520)}px`;

const sameList = (a: ReadonlyArray<string>, b: ReadonlyArray<string>) =>
  a.length === b.length && a.every((value, index) => value === b[index]);

/** A row of the tree as its menu sees it; a directory's path has no trailing slash. */
export interface FileTreeTarget {
  readonly path: string;
  readonly kind: "file" | "directory";
}

/** What the page does to an editable tree from outside it. */
export interface FileTreeHandle {
  /** Shows a new row at `path` (a directory when it ends with `/`) and starts renaming it. */
  readonly create: (path: string) => void;
}

export interface FileTreeMenuActions {
  readonly close: (options?: { readonly restoreFocus: boolean }) => void;
  readonly rename: () => void;
}

interface FileTreeEditing {
  readonly canRename: (target: FileTreeTarget) => boolean;
  /** An inline rename was confirmed; the tree shows the paths it is given next, so a refused rename springs back. */
  readonly onRename: (from: string, to: string, kind: FileTreeTarget["kind"]) => void;
  readonly onRenameError: (message: string) => void;
  /**
   * The row's menu. `close` gives focus back to the row, unless told not to: an action that starts an inline rename
   * (`FileTreeHandle.create`) keeps it for the rename's input. `rename` starts renaming the row inline.
   */
  readonly menu: (target: FileTreeTarget, actions: FileTreeMenuActions) => ReactNode;
  readonly handle?: Ref<FileTreeHandle> | undefined;
}

const canonical = (target: FileTreeTarget) => (target.kind === "directory" ? `${target.path}/` : target.path);

/**
 * A row's menu: Base UI's, so the arrow keys, Home, End and typing move through it and Escape closes it. It opens under
 * the row's "…" button, its right edge on the button's, or at the pointer for a right click (whose anchor has no
 * width). It renders inside the tree's slot, so the tree sees clicks in it as its own, and is positioned against the
 * viewport, which the tree's shadow root does not offset.
 */
function TreeMenu({ context, children }: { readonly context: ContextMenuOpenContext; readonly children: ReactNode }) {
  const [container, setContainer] = useState<HTMLDivElement | null>(null);
  const { anchorRect } = context;
  const atPointer = anchorRect.width === 0;
  return (
    <div ref={setContainer}>
      {container === null ? null : (
        <DropdownMenu
          open
          modal={false}
          onOpenChange={(open) => {
            if (!open) {
              context.close();
            }
          }}
        >
          <DropdownMenuContent
            container={container}
            positionMethod="fixed"
            anchor={
              atPointer
                ? { getBoundingClientRect: () => DOMRect.fromRect({ x: anchorRect.left, y: anchorRect.top }) }
                : context.anchorElement
            }
            align={atPointer ? "start" : "end"}
            sideOffset={atPointer ? 0 : 4}
            className="w-auto min-w-48"
          >
            {children}
          </DropdownMenuContent>
        </DropdownMenu>
      )}
    </div>
  );
}

export function FileTree({
  paths,
  selected,
  onSelect,
  status,
  className,
  label = "Files",
  editing,
  fill = false,
}: {
  readonly paths: ReadonlyArray<string>;
  readonly selected: string | null;
  readonly onSelect: (path: string) => void;
  /** Changed files, marked in the tree. */
  readonly status?: ReadonlyMap<string, GitStatus> | undefined;
  readonly className?: string | undefined;
  readonly label?: string;
  readonly editing?: FileTreeEditing | undefined;
  /** Fill the parent's height instead of fitting the rows. */
  readonly fill?: boolean;
}) {
  const { resolvedTheme } = useTheme();
  // The model keeps the first selection handler it is given: it calls the latest one through this.
  const select = useRef(onSelect);
  useLayoutEffect(() => {
    select.current = onSelect;
  });
  // Like the selection handler, the model keeps the first rename handlers: they call the latest editing props.
  const edit = useRef(editing);
  useLayoutEffect(() => {
    edit.current = editing;
  });
  // A confirmed rename moves the row in the model at once; this makes the paths given next replace it either way.
  const [renames, setRenames] = useState(0);
  // While the selection is set from `selected`, the model's own selection events are not the user's.
  const syncing = useRef(false);
  const editable = editing !== undefined;
  const { model } = useFileTree({
    paths,
    initialExpansion: "open",
    // An editable tree shows every directory as its own row, so each has its menu.
    flattenEmptyDirectories: !editable,
    renaming: editable
      ? {
          canRename: (item) =>
            edit.current?.canRename({
              path: item.path.replace(/\/$/, ""),
              kind: item.isFolder ? "directory" : "file",
            }) ?? false,
          onRename: (event) => {
            shown.current = [];
            setRenames((count) => count + 1);
            edit.current?.onRename(
              event.sourcePath.replace(/\/$/, ""),
              event.destinationPath.replace(/\/$/, ""),
              event.isFolder ? "directory" : "file",
            );
          },
          onError: (message) => edit.current?.onRenameError(message),
        }
      : false,
    composition: { contextMenu: { enabled: editable, triggerMode: "both", buttonVisibility: "when-needed" } },
    density: "compact",
    search: false,
    initialSelectedPaths: selected === null ? [] : [selected],
    unsafeCSS: treeCss,
    onSelectionChange: (selection) => {
      const path = selection.at(-1);
      if (!syncing.current && path !== undefined && !path.endsWith("/")) {
        select.current(path);
      }
    },
  });

  // The model is imperative: new paths, statuses and the selection are pushed into it.
  const shown = useRef(paths);
  useEffect(() => {
    if (!sameList(shown.current, paths)) {
      shown.current = paths;
      model.resetPaths(paths);
    }
  }, [model, paths, renames]);

  useImperativeHandle(
    editing?.handle,
    () => ({
      create: (path) => {
        model.add(path);
        model.startRenaming(path);
      },
    }),
    [model],
  );

  useEffect(() => {
    const entries: Array<GitStatusEntry> = [...(status ?? new Map<string, GitStatus>())].map(([path, value]) => ({
      path,
      status: value,
    }));
    model.setGitStatus(entries);
  }, [model, status]);

  useEffect(() => {
    syncing.current = true;
    for (const path of model.getSelectedPaths()) {
      if (path !== selected) {
        model.getItem(path)?.deselect();
      }
    }
    if (selected !== null) {
      const item = model.getItem(selected);
      if (item !== null && !item.isSelected()) {
        item.select();
      }
    }
    syncing.current = false;
  }, [model, selected, paths]);

  const style: CSSProperties = {
    height: fill ? "100%" : heightOf(rowsOf(paths)),
    colorScheme: resolvedTheme === "dark" ? "dark" : "light",
  };
  return (
    <div className={cn("grid gap-1", className)}>
      {editing === undefined ? (
        <PierreTree model={model} aria-label={label} style={style} />
      ) : (
        <PierreTree
          model={model}
          aria-label={label}
          style={style}
          renderContextMenu={(item, context) => {
            const target: FileTreeTarget = { path: item.path.replace(/\/$/, ""), kind: item.kind };
            return (
              <TreeMenu context={context}>
                {editing.menu(target, {
                  close: (options) => context.close(options),
                  rename: () => {
                    context.close({ restoreFocus: false });
                    model.startRenaming(canonical(target));
                  },
                })}
              </TreeMenu>
            );
          }}
        />
      )}
    </div>
  );
}
