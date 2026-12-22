import type * as Skill from "@agx-hub/domain/Skill";
import { Link } from "@tanstack/react-router";
import Markdown from "react-markdown";
import remarkGfm from "remark-gfm";
import { skillLabel } from "#/components/skill-name.tsx";
import { Badge } from "#/components/ui/badge.tsx";
import { cn } from "cn";

/** A commit as its first 12 hex digits, the full hash on hover. */
export function CommitLabel({ commit }: { readonly commit: string | null }) {
  return commit === null ? (
    <span className="text-muted-foreground">none</span>
  ) : (
    <span className="font-mono text-xs" title={commit}>
      {commit.slice(0, 12)}
    </span>
  );
}

/** How a source changes: its update policy and ref, or "edited in agx hub" for a local one. */
export function PolicyLabel({ source }: { readonly source: Skill.SkillSource }) {
  return source.git === null ? (
    <Badge variant="secondary">local</Badge>
  ) : (
    <span className="inline-flex items-center gap-2">
      <Badge variant="outline">{source.git.policy}</Badge>
      <span className="font-mono text-xs">{source.git.ref}</span>
    </span>
  );
}

/** Where a source's skills come from, in one line: its repository and directory, or agx hub itself. */
export const originLine = (source: Skill.SkillSource): string =>
  source.git === null
    ? "Kept and edited in agx hub"
    : `${source.git.repositoryUrl}${source.git.subpath === "" ? "" : ` · ${source.git.subpath}`}`;

/** Whether the last check failed, the lock was rolled back behind the ref, or all is current. */
export function StatusBadge({ source }: { readonly source: Skill.SkillSource }) {
  if (source.git === null) {
    return <Badge variant="outline">{source.lockedCommit === null ? "empty" : "saved"}</Badge>;
  }
  if (source.lastCheckError !== null) {
    return (
      <Badge variant="destructive" title={source.lastCheckError}>
        check failed
      </Badge>
    );
  }
  if (source.latestCommit !== null && source.lockedCommit !== source.latestCommit) {
    return <Badge variant="secondary">rolled back</Badge>;
  }
  return <Badge variant="outline">{source.git.policy === "pinned" ? "pinned" : "up to date"}</Badge>;
}

export function ProblemList({ problems }: { readonly problems: ReadonlyArray<Skill.ImportProblem> }) {
  if (problems.length === 0) {
    return null;
  }
  return (
    <details className="mt-3 text-sm">
      <summary className="cursor-pointer text-muted-foreground">
        {problems.length} problem{problems.length === 1 ? "" : "s"}
      </summary>
      <ul className="mt-1 grid gap-1">
        {problems.map((problem) => (
          <li key={`${problem.path}:${problem.message}`}>
            <span className="font-mono text-xs">{problem.path}</span>: {problem.message}
          </li>
        ))}
      </ul>
    </details>
  );
}

/** A relative link's target inside the skill, as a manifest path (`./tests.md` and `tests.md#x` are `tests.md`). */
const linkedPath = (href: string): string => href.replace(/^\.\//, "").replace(/[#?].*$/, "");

/**
 * A skill's Markdown, rendered without raw HTML: skill content is untrusted. Links to the skill's own `files` open
 * them in the viewer (`onOpen`) instead of leaving the app; other links open in a new tab.
 */
export function MarkdownView({
  markdown,
  files = [],
  onOpen,
}: {
  readonly markdown: string;
  readonly files?: ReadonlyArray<string>;
  readonly onOpen?: ((path: string) => void) | undefined;
}) {
  return (
    <div className="prose-sm max-w-none min-w-0 text-sm leading-relaxed wrap-break-word [&_table]:block [&_table]:overflow-x-auto [&_a]:underline [&_a]:underline-offset-2 [&_code]:rounded [&_code]:bg-muted [&_code]:px-1 [&_h1]:mt-4 [&_h1]:text-lg [&_h1]:font-semibold [&_h2]:mt-4 [&_h2]:font-semibold [&_h3]:mt-3 [&_h3]:font-medium [&_li]:ml-5 [&_ol]:list-decimal [&_p]:my-2 [&_pre]:overflow-x-auto [&_pre]:rounded-md [&_pre]:bg-muted [&_pre]:p-3 [&_pre_code]:bg-transparent [&_pre_code]:p-0 [&_table]:my-2 [&_td]:border [&_td]:px-2 [&_th]:border [&_th]:px-2 [&_ul]:list-disc">
      <Markdown
        remarkPlugins={[remarkGfm]}
        components={{
          a: ({ href, children }) => {
            const path = href === undefined ? undefined : linkedPath(href);
            return path !== undefined && onOpen !== undefined && files.includes(path) ? (
              <button
                type="button"
                className="cursor-pointer underline underline-offset-2"
                onClick={() => onOpen(path)}
              >
                {children}
              </button>
            ) : (
              <a href={href} target="_blank" rel="noreferrer noopener">
                {children}
              </a>
            );
          },
        }}
      >
        {markdown}
      </Markdown>
    </div>
  );
}

/** `SKILL.md` without its frontmatter block, which the viewer shows as fields. */
export const withoutFrontmatter = (markdown: string): string => {
  const match = /^---\r?\n[\s\S]*?\r?\n---\r?\n?/.exec(markdown);
  return match === null ? markdown : markdown.slice(match[0].length);
};

export const formatBytes = (bytes: number): string =>
  bytes < 1024
    ? `${bytes} B`
    : bytes < 1024 * 1024
      ? `${(bytes / 1024).toFixed(1)} KiB`
      : `${(bytes / 1024 / 1024).toFixed(1)} MiB`;

/** Who made a version and why: a local save's author and message (if it has one), or the ref a Git commit was imported from. */
export function VersionNote({
  author,
  message,
  resolvedRef,
}: {
  readonly author: Skill.VersionAuthor | null;
  readonly message: string | null;
  readonly resolvedRef: string;
}) {
  return author === null && message === null ? (
    <span className="font-mono text-xs text-muted-foreground">{resolvedRef}</span>
  ) : (
    <span className="text-sm">
      {message === null ? null : <span className="mr-2">{message}</span>}
      {author === null ? null : <span className="text-xs text-muted-foreground">{author.name}</span>}
    </span>
  );
}

/** A fork's origin, linking to the skill it came from. */
export function OriginLabel({ origin }: { readonly origin: Skill.SkillOrigin }) {
  return (
    <span className="inline-flex flex-wrap items-center gap-1 text-xs text-muted-foreground">
      fork of
      <Link
        to="/skills/$sourceId/$skillName"
        params={{ sourceId: origin.sourceId, skillName: origin.skillName }}
        className="font-mono hover:text-foreground hover:underline"
      >
        {skillLabel(origin.skillName)} of {origin.sourceId}
      </Link>
      at <CommitLabel commit={origin.commit} />
    </span>
  );
}

/**
 * The start of some Markdown as plain text, clamped to two lines: every element is unwrapped to its text, and the
 * line breaks between blocks collapse to spaces. Only the first part is parsed; the clamp shows less anyway.
 */
export function MarkdownExcerpt({ markdown, className }: { readonly markdown: string; readonly className?: string }) {
  return (
    <div className={cn("line-clamp-2 text-sm break-words", className)}>
      <Markdown remarkPlugins={[remarkGfm]} allowedElements={[]} unwrapDisallowed>
        {markdown.slice(0, 600)}
      </Markdown>
    </div>
  );
}
