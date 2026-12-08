import { cn } from "#/lib/utils.ts";

/**
 * One line that, when too long, cuts its middle rather than its end: the tail, where paths and remotes say which
 * project, stays whole, and the head gives way with an ellipsis.
 */
export function MiddleTruncate({
  text,
  className,
}: {
  readonly text: string;
  readonly className?: string | undefined;
}) {
  const cut = tailStart(text);
  return (
    <span className={cn("flex min-w-0", className)}>
      <span className="truncate">{text.slice(0, cut)}</span>
      <span className="shrink-0 whitespace-pre">{text.slice(cut)}</span>
    </span>
  );
}

// The last path segment when it is short enough to keep whole, else a fixed number of characters.
const tailStart = (text: string) => {
  const slash = text.trimEnd().replace(/\/+$/, "").lastIndexOf("/");
  const segment = slash === -1 ? -1 : slash + 1;
  return segment > 0 && text.length - segment <= 24 ? segment : Math.max(0, text.length - 12);
};
