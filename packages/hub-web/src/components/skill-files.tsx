/**
 * The files of a skill draft: a tree to add, rename, delete, upload and mark files executable in, beside the editor of
 * the file selected. The existing skill editor and the editor of a new skill share it; the draft and the selected file
 * are theirs.
 */
import * as Skill from "@agx-hub/domain/Skill";
import * as Base64 from "effect/encoding/Base64";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import { CircleAlert, FilePlus, FolderPlus, Pencil, RotateCcw, Trash2, Upload } from "lucide-react";
import type { LucideIcon } from "lucide-react";
import { useRef, useState } from "react";
import type { ReactNode, RefObject } from "react";
import type { GitStatus } from "@pierre/trees";
import { CodeEditor } from "#/components/lazy-code.tsx";
import { FileTree } from "#/components/file-tree.tsx";
import type { FileTreeHandle, FileTreeMenuActions, FileTreeTarget } from "#/components/file-tree.tsx";
import { formatBytes } from "#/components/skills.tsx";
import { Alert, AlertDescription, AlertTitle } from "#/components/ui/alert.tsx";
import { Badge } from "#/components/ui/badge.tsx";
import { Button } from "#/components/ui/button.tsx";
import { DropdownMenuCheckboxItem, DropdownMenuItem, DropdownMenuSeparator } from "#/components/ui/dropdown-menu.tsx";
import { renamed, withFile, withText } from "#/lib/skill-files.ts";
import { useFillHeight } from "#/lib/fill-height.ts";
import { cn } from "#/lib/utils.ts";
import type { Files, FileState } from "#/lib/skill-files.ts";

/** Every path of the draft and of the version it started from, deleted ones included, sorted. */
export const pathsOf = (draft: Files, baseFiles: Files): ReadonlyArray<string> =>
  [...new Set([...draft.keys(), ...baseFiles.keys()])].toSorted();

export function SkillFiles({
  draft,
  baseFiles,
  setDraft,
  selected,
  select,
  status,
  editorKey,
  onSkillMdBlur,
  focusSkillMd = false,
}: {
  readonly draft: Files;
  /** The version the draft started from: what a deleted file is restored from. Empty for a new skill. */
  readonly baseFiles: Files;
  readonly setDraft: (next: Files) => void;
  readonly selected: string;
  readonly select: (path: string) => void;
  readonly status: ReadonlyMap<string, GitStatus>;
  /** Changes when the draft starts over from another version, so each file's editor starts fresh. */
  readonly editorKey: string;
  readonly onSkillMdBlur?: (() => void) | undefined;
  /** Put the cursor at the end of `SKILL.md` when its editor opens. */
  readonly focusSkillMd?: boolean;
}) {
  const paths = pathsOf(draft, baseFiles);
  const file = draft.get(selected);

  // The tree's own state: folders made in this draft that hold no file yet, and why the last tree edit was refused.
  const [folders, setFolders] = useState<ReadonlySet<string>>(new Set());
  const [treeError, setTreeError] = useState<string | null>(null);
  const tree = useRef<FileTreeHandle>(null);
  const treePaths = [
    ...paths,
    ...[...folders].flatMap((folder) => (paths.some((path) => path.startsWith(`${folder}/`)) ? [] : [`${folder}/`])),
  ];
  const taken = (path: string) => treePaths.some((existing) => existing === path || existing.startsWith(`${path}/`));
  /** `name`, or `name-2`, `name-3`… (before `extension`), whichever is free in `directory`. */
  const freePath = (directory: string, name: string, extension: string) => {
    const prefix = directory === "" ? "" : `${directory}/`;
    let candidate = `${prefix}${name}${extension}`;
    for (let index = 2; taken(candidate); index++) {
      candidate = `${prefix}${name}-${index}${extension}`;
    }
    return candidate;
  };

  /** A new empty file in `directory`, named inline in the tree; open in the editor. */
  const createFile = (directory: string) => {
    const path = freePath(directory, "untitled", ".md");
    setTreeError(null);
    setDraft(withFile(draft, path, { path, executable: false, text: "", hash: null, upload: null, size: 0 }));
    select(path);
    tree.current?.create(path);
  };
  /** A new folder in `directory`, named inline; it stays in the tree, and in the version, once it holds a file. */
  const createFolder = (directory: string) => {
    const path = freePath(directory, "new-folder", "");
    setTreeError(null);
    setFolders(new Set([...folders, path]));
    tree.current?.create(`${path}/`);
  };

  const renameItem = (from: string, to: string, kind: "file" | "directory") => {
    const moves: ReadonlyArray<readonly [string, string]> =
      kind === "file"
        ? [[from, to]]
        : [...draft.keys()].flatMap((path) =>
            path.startsWith(`${from}/`) ? [[path, `${to}${path.slice(from.length)}`] as const] : [],
          );
    const invalid = moves.find(([, next]) => !isFilePath(next));
    if (invalid !== undefined) {
      setTreeError(`${invalid[1]} is no valid path: use relative paths whose segments do not start with a dot`);
      return;
    }
    const clash = moves.find(([, next]) => draft.has(next));
    if (clash !== undefined) {
      setTreeError(`The skill already has ${clash[1]}`);
      return;
    }
    setTreeError(null);
    setDraft(moves.reduce((files, [old, next]) => renamed(files, old, next), draft));
    if (kind === "directory") {
      setFolders(
        new Set(
          [...folders].map((folder) =>
            folder === from || folder.startsWith(`${from}/`) ? `${to}${folder.slice(from.length)}` : folder,
          ),
        ),
      );
    }
    const moved = moves.find(([old]) => old === selected);
    if (moved !== undefined) {
      select(moved[1]);
    }
  };

  const removeItem = (target: FileTreeTarget) => {
    setTreeError(null);
    if (target.kind === "file") {
      setDraft(withFile(draft, target.path, null));
      return;
    }
    setDraft(
      [...draft.keys()]
        .filter((path) => path.startsWith(`${target.path}/`))
        .reduce((files, path) => withFile(files, path, null), draft),
    );
    setFolders(
      new Set([...folders].filter((folder) => folder !== target.path && !folder.startsWith(`${target.path}/`))),
    );
  };

  // One file input serves every upload: adding a file to a folder, or replacing a file's bytes in place.
  const uploadInput = useRef<HTMLInputElement>(null);
  const [uploadTarget, setUploadTarget] = useState<UploadTarget>({ kind: "add", directory: "" });
  const pickUpload = (target: UploadTarget) => {
    setUploadTarget(target);
    uploadInput.current?.click();
  };
  const uploaded = (picked: File, base64: string) => {
    if (uploadTarget.kind === "replace") {
      const existing = draft.get(uploadTarget.path);
      setDraft(
        withFile(draft, uploadTarget.path, {
          ...uploadedFile(uploadTarget.path, base64, picked.size),
          executable: existing?.executable ?? false,
        }),
      );
      return;
    }
    const path = `${uploadTarget.directory === "" ? "" : `${uploadTarget.directory}/`}${picked.name}`;
    if (!isFilePath(path)) {
      setTreeError(`${path} is no valid path: use names that do not start with a dot`);
      return;
    }
    setTreeError(null);
    setDraft(withFile(draft, path, uploadedFile(path, base64, picked.size)));
    select(path);
  };

  /** The menu of one row of the tree. */
  const itemMenu = (target: FileTreeTarget, actions: FileTreeMenuActions): ReactNode => {
    const run = (action: () => void) => () => {
      actions.close();
      action();
    };
    /** An action whose new row is named inline: the rename's input takes the focus, not the row. */
    const create = (action: () => void) => () => {
      actions.close({ restoreFocus: false });
      action();
    };
    if (target.kind === "directory") {
      return (
        <>
          <MenuItem icon={FilePlus} label="New file" onSelect={create(() => createFile(target.path))} />
          <MenuItem icon={FolderPlus} label="New folder" onSelect={create(() => createFolder(target.path))} />
          <MenuItem
            icon={Upload}
            label="Upload a file…"
            onSelect={run(() => pickUpload({ kind: "add", directory: target.path }))}
          />
          <DropdownMenuSeparator />
          <MenuItem icon={Pencil} label="Rename" onSelect={actions.rename} />
          <MenuItem icon={Trash2} label="Delete" destructive onSelect={run(() => removeItem(target))} />
        </>
      );
    }
    const current = draft.get(target.path);
    if (current === undefined) {
      return (
        <MenuItem
          icon={RotateCcw}
          label="Restore"
          onSelect={run(() => setDraft(withFile(draft, target.path, baseFiles.get(target.path) ?? null)))}
        />
      );
    }
    const fixed = target.path === "SKILL.md";
    return (
      <>
        {fixed ? null : <MenuItem icon={Pencil} label="Rename" onSelect={actions.rename} />}
        <DropdownMenuCheckboxItem
          closeOnClick={false}
          checked={current.executable}
          onClick={run(() => setDraft(withFile(draft, target.path, { ...current, executable: !current.executable })))}
        >
          Executable
        </DropdownMenuCheckboxItem>
        <MenuItem
          icon={Upload}
          label="Replace with an upload…"
          onSelect={run(() => pickUpload({ kind: "replace", path: target.path }))}
        />
        {fixed ? null : (
          <>
            <DropdownMenuSeparator />
            <MenuItem icon={Trash2} label="Delete" destructive onSelect={run(() => removeItem(target))} />
          </>
        )}
      </>
    );
  };

  return (
    <>
      {treeError === null ? null : (
        <Alert variant="destructive">
          <CircleAlert />
          <AlertTitle>Could not change the files</AlertTitle>
          <AlertDescription>{treeError}</AlertDescription>
        </Alert>
      )}
      <UploadInput
        input={uploadInput}
        onPicked={uploaded}
        onUnreadable={() => setTreeError("The browser could not read that file; pick it again")}
      />
      <SkillFilesFrame
        treeActions={
          <>
            <Button
              size="icon-sm"
              variant="ghost"
              title="New file"
              aria-label="New file"
              onClick={() => createFile("")}
            >
              <FilePlus />
            </Button>
            <Button
              size="icon-sm"
              variant="ghost"
              title="New folder"
              aria-label="New folder"
              onClick={() => createFolder("")}
            >
              <FolderPlus />
            </Button>
            <Button
              size="icon-sm"
              variant="ghost"
              title="Upload a file"
              aria-label="Upload a file"
              onClick={() => pickUpload({ kind: "add", directory: "" })}
            >
              <Upload />
            </Button>
          </>
        }
        tree={
          <FileTree
            paths={treePaths}
            selected={selected}
            onSelect={select}
            status={status}
            fill
            className="min-h-0 p-1"
            editing={{
              handle: tree,
              // A row made by "New file" is not in the draft the tree last saw yet; any other path the draft lacks
              // (a deleted file) renames to nothing, and the tree shows it back where it was.
              canRename: (target) => target.kind === "directory" || target.path !== "SKILL.md",
              onRename: renameItem,
              onRenameError: setTreeError,
              menu: itemMenu,
            }}
          />
        }
        fileHeader={
          <>
            <span className="min-w-0 font-mono text-xs break-all">{selected}</span>
            {status.has(selected) ? <Badge variant="secondary">{status.get(selected)}</Badge> : null}
            {file?.executable === true ? <Badge variant="outline">executable</Badge> : null}
          </>
        }
      >
        {file === undefined ? (
          <div className="grid content-start justify-items-start gap-2 p-4 text-sm text-muted-foreground">
            Deleted in this draft.
            <Button
              size="sm"
              variant="outline"
              onClick={() => setDraft(withFile(draft, selected, baseFiles.get(selected) ?? null))}
            >
              <RotateCcw />
              Restore it
            </Button>
          </div>
        ) : file.text === null ? (
          <p className="p-4 text-sm text-muted-foreground">
            Binary file, {formatBytes(file.size)}
            {file.upload === null ? "" : ", uploaded in this draft"}. Replace it with an upload (in its menu) to change
            it.
          </p>
        ) : (
          <CodeEditor
            key={`${selected}:${editorKey}`}
            path={selected}
            value={file.text}
            onChange={(text) => setDraft(withText(draft, selected, text))}
            onBlur={selected === "SKILL.md" ? onSkillMdBlur : undefined}
            focusAtEnd={focusSkillMd && selected === "SKILL.md"}
            className="h-full rounded-none border-0"
          />
        )}
      </SkillFilesFrame>
    </>
  );
}

/**
 * The frame a skill's files show in, read or edited alike: the tree on the left under a "Files" bar (with
 * `treeActions`), the selected file on the right under a bar of its own (`fileHeader`). It fills the window down to its bottom;
 * the tree and `children` scroll inside it.
 */
export function SkillFilesFrame({
  treeLabel = "Files",
  fill = true,
  treeActions,
  tree,
  fileHeader,
  children,
}: {
  readonly treeLabel?: string;
  /** Fill the window's height; a fixed height otherwise, for frames shown one under another. */
  readonly fill?: boolean;
  readonly treeActions?: ReactNode;
  readonly tree: ReactNode;
  readonly fileHeader: ReactNode;
  readonly children: ReactNode;
}) {
  const frame = useFillHeight<HTMLDivElement>({ enabled: fill });
  return (
    <div
      ref={frame}
      className={cn(
        "grid min-h-[28rem] grid-rows-[minmax(0,12rem)_minmax(0,1fr)] overflow-hidden rounded-xl border bg-card md:grid-cols-[16rem_minmax(0,1fr)] md:grid-rows-1 lg:grid-cols-[18rem_minmax(0,1fr)]",
        fill ? "h-[calc(100svh-12rem)]" : "h-[32rem]",
      )}
    >
      <div className="grid min-h-0 grid-rows-[auto_minmax(0,1fr)] border-b md:border-r md:border-b-0">
        <div className="flex h-10 items-center gap-1 border-b pr-1 pl-3">
          <span className="text-xs font-medium text-muted-foreground">{treeLabel}</span>
          <div className="ml-auto flex">{treeActions}</div>
        </div>
        {tree}
      </div>
      <div className="grid min-h-0 min-w-0 grid-rows-[auto_minmax(0,1fr)]">
        <div className="flex h-10 items-center gap-2 overflow-hidden border-b px-3">{fileHeader}</div>
        {children}
      </div>
    </div>
  );
}

const isFilePath = Schema.is(Skill.FilePath);

/** The file an upload adds: text when its bytes are UTF-8, so it stays editable, its bytes otherwise. */
const uploadedFile = (path: string, base64: string, size: number): FileState => {
  const text = Option.flatMap(Result.getSuccess(Base64.decode(base64)), (bytes) =>
    Option.liftThrowable(() => new TextDecoder("utf-8", { fatal: true }).decode(bytes))(),
  );
  return Option.match(text, {
    onNone: () => ({ path, executable: false, text: null, hash: null, upload: base64, size }),
    onSome: (decoded) => ({ path, executable: false, text: decoded, hash: null, upload: null, size }),
  });
};

/** Where an upload goes: a new file in a directory (`""` for the skill's root), or in place of a file. */
type UploadTarget =
  | { readonly kind: "add"; readonly directory: string }
  | { readonly kind: "replace"; readonly path: string };

/** The hidden file input every upload of the editor goes through. */
function UploadInput({
  input,
  onPicked,
  onUnreadable,
}: {
  readonly input: RefObject<HTMLInputElement | null>;
  readonly onPicked: (picked: File, base64: string) => void;
  readonly onUnreadable: () => void;
}) {
  return (
    <input
      ref={input}
      type="file"
      className="hidden"
      aria-label="File to upload"
      onChange={(event) => {
        const picked = event.target.files?.[0];
        event.target.value = "";
        if (picked === undefined) {
          return;
        }
        void picked
          .arrayBuffer()
          .then((buffer) => onPicked(picked, Base64.encode(new Uint8Array(buffer))), onUnreadable);
      }}
    />
  );
}

/** An action of a row's menu; it closes the menu itself, as its action needs (see `FileTreeMenuActions`). */
function MenuItem({
  icon: Icon,
  label,
  onSelect,
  destructive = false,
}: {
  readonly icon: LucideIcon;
  readonly label: string;
  readonly onSelect: () => void;
  readonly destructive?: boolean;
}) {
  return (
    <DropdownMenuItem closeOnClick={false} variant={destructive ? "destructive" : "default"} onClick={onSelect}>
      <Icon />
      {label}
    </DropdownMenuItem>
  );
}
