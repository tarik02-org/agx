/**
 * Every diff of the app: the files that differ between two sets of a skill's files, through `@pierre/diffs`, beside a
 * tree of the changed files.
 */
import { MultiFileDiff } from "@pierre/diffs/react";
import type { GitStatus } from "@pierre/trees";
import { useTheme } from "next-themes";
import { useState } from "react";
import type { ReactNode } from "react";
import { FileTree } from "#/components/file-tree.tsx";
import { SkillFilesFrame } from "#/components/skill-files.tsx";
import { Badge } from "#/components/ui/badge.tsx";
import { changesBetween, diffInputOf } from "#/lib/skill-files.ts";
import type { FileChange, Files } from "#/lib/skill-files.ts";

const statusOf: Readonly<Record<FileChange["kind"], GitStatus>> = {
  added: "added",
  modified: "modified",
  deleted: "deleted",
};

const badgeOf = { added: "default", modified: "secondary", deleted: "destructive" } as const;

/** One file's diff: added, deleted or changed. */
function FileDiff({ change }: { readonly change: FileChange }) {
  const { resolvedTheme } = useTheme();
  const options = {
    diffStyle: "unified" as const,
    overflow: "wrap" as const,
    themeType: resolvedTheme === "dark" ? ("dark" as const) : ("light" as const),
    disableFileHeader: true,
    lineDiffType: "word" as const,
  };
  const input = diffInputOf(change);
  return input === null ? null : <MultiFileDiff {...input} options={options} />;
}

const anchorOf = (path: string) => `diff-${encodeURIComponent(path)}`;

/**
 * The changes from `before` to `after`, file by file, in the frame skills' files show in: the changed files' tree on
 * the left, their diffs scrolling on the right under a bar holding `toolbar`. `actions` renders buttons in a file's
 * header.
 */
export function SkillDiff({
  before,
  after,
  empty = "No differences.",
  actions,
  toolbar,
  fill = true,
}: {
  readonly before: Files;
  readonly after: Files;
  readonly empty?: string;
  readonly actions?: ((change: FileChange) => ReactNode) | undefined;
  readonly toolbar?: ReactNode;
  /** Fill the window's height; a fixed height otherwise, for diffs shown one under another. */
  readonly fill?: boolean;
}) {
  const changes = changesBetween(before, after);
  const [selected, setSelected] = useState<string | null>(null);
  const show = (path: string) => {
    setSelected(path);
    document.getElementById(anchorOf(path))?.scrollIntoView({ behavior: "smooth", block: "start" });
  };
  return (
    <SkillFilesFrame
      treeLabel="Changed files"
      fill={fill}
      tree={
        <FileTree
          className="min-h-0 p-1"
          fill
          label="Changed files"
          paths={changes.map((change) => change.path)}
          status={new Map(changes.map((change) => [change.path, statusOf[change.kind]]))}
          selected={selected}
          onSelect={show}
        />
      }
      fileHeader={
        toolbar ?? (
          <span className="text-xs text-muted-foreground">
            {changes.length} changed file{changes.length === 1 ? "" : "s"}
          </span>
        )
      }
    >
      {changes.length === 0 ? (
        <p className="p-6 text-center text-sm text-muted-foreground">{empty}</p>
      ) : (
        <div className="grid min-h-0 min-w-0 content-start overflow-auto">
          {changes.map((change) => (
            <section key={change.path} id={anchorOf(change.path)} className="min-w-0 border-b last:border-b-0">
              <header className="sticky top-0 z-10 flex flex-wrap items-center gap-2 border-b bg-muted px-3 py-1">
                <span className="font-mono text-xs">{change.path}</span>
                <Badge variant={badgeOf[change.kind]}>{change.kind}</Badge>
                <span className="ml-auto flex gap-1">{actions?.(change)}</span>
              </header>
              <FileDiff change={change} />
            </section>
          ))}
        </div>
      )}
    </SkillFilesFrame>
  );
}
