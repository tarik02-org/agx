/**
 * Diff view for two versions of an instructions resource: metadata changes (name, order, description) and the Markdown
 * content diff through `@pierre/diffs`.
 */
import type * as Resource from "@agx-hub/domain/Resource";
import { MultiFileDiff } from "@pierre/diffs/react";
import { useTheme } from "next-themes";
import type { ReactNode } from "react";
import { Badge } from "#/components/ui/badge.tsx";
import { Card } from "#/components/ui/card.tsx";

interface FieldChange {
  readonly label: string;
  readonly before: string | null;
  readonly after: string;
}

const metadataChanges = (
  before: Resource.InstructionVersion | undefined,
  after: Resource.InstructionVersion,
): ReadonlyArray<FieldChange> => {
  if (before === undefined) {
    return [
      { label: "Name", before: null, after: after.name },
      { label: "Order", before: null, after: String(after.order) },
      ...(after.description === "" ? [] : [{ label: "Description", before: null, after: after.description }]),
    ];
  }
  const changes: Array<FieldChange> = [];
  if (before.name !== after.name) {
    changes.push({ label: "Name", before: before.name, after: after.name });
  }
  if (before.order !== after.order) {
    changes.push({ label: "Order", before: String(before.order), after: String(after.order) });
  }
  if (before.description !== after.description) {
    changes.push({ label: "Description", before: before.description, after: after.description });
  }
  return changes;
};

/** The changes from `before` (or nothing) to `after` for an instructions resource. */
export function InstructionDiff({
  resourceId,
  before,
  after,
  toolbar,
  empty = "The two versions are identical.",
}: {
  readonly resourceId: Resource.ResourceId;
  readonly before: Resource.InstructionVersion | undefined;
  readonly after: Resource.InstructionVersion | undefined;
  readonly toolbar?: ReactNode;
  readonly empty?: string;
}) {
  const { resolvedTheme } = useTheme();
  const options = {
    diffStyle: "unified" as const,
    overflow: "wrap" as const,
    themeType: resolvedTheme === "dark" ? ("dark" as const) : ("light" as const),
    disableFileHeader: true,
    lineDiffType: "word" as const,
  };
  const fields = after === undefined ? [] : metadataChanges(before, after);
  const contentChanged = after !== undefined && (before === undefined || before.content !== after.content);
  const fileName = `${resourceId}.md`;
  return (
    <Card className="min-w-0 gap-0 overflow-hidden py-0">
      <div className="flex min-h-10 flex-wrap items-center gap-2 border-b bg-muted/40 px-3 py-1.5">
        {toolbar ?? <span className="font-mono text-xs text-muted-foreground">{fileName}</span>}
      </div>
      {after === undefined || (!contentChanged && fields.length === 0) ? (
        <p className="p-6 text-center text-sm text-muted-foreground">{empty}</p>
      ) : (
        <div className="grid min-w-0">
          {fields.length === 0 ? null : (
            <dl className="grid grid-cols-[max-content_minmax(0,1fr)] gap-x-6 gap-y-1.5 border-b px-4 py-3 text-sm">
              {fields.map((change) => (
                <div key={change.label} className="contents">
                  <dt className="text-xs font-medium text-muted-foreground">{change.label}</dt>
                  <dd className="min-w-0 wrap-break-word">
                    {change.before === null ? (
                      <span>{change.after}</span>
                    ) : (
                      <span className="flex flex-wrap items-baseline gap-2">
                        <span className="text-muted-foreground line-through">{change.before || "(empty)"}</span>
                        <span className="text-muted-foreground">→</span>
                        <span>{change.after || "(empty)"}</span>
                      </span>
                    )}
                  </dd>
                </div>
              ))}
            </dl>
          )}
          {contentChanged ? (
            <section className="min-w-0">
              <header className="flex items-center gap-2 border-b bg-muted px-3 py-1">
                <span className="font-mono text-xs">{fileName}</span>
                <Badge variant={before === undefined ? "default" : "secondary"}>
                  {before === undefined ? "added" : "modified"}
                </Badge>
              </header>
              <MultiFileDiff
                oldFile={before === undefined ? null : { name: fileName, contents: before.content }}
                newFile={{ name: fileName, contents: after.content }}
                options={options}
              />
            </section>
          ) : (
            <p className="p-4 text-xs text-muted-foreground">Instructions text unchanged.</p>
          )}
        </div>
      )}
    </Card>
  );
}
