/**
 * What every harness credential (an API token or an OAuth grant) sets for itself: how its harness gets MCP server
 * tools and the context tags its connections carry. Both save each change at once.
 */
import type { ApiToken } from "@agx-hub/domain";
import { useMutation } from "@tanstack/react-query";
import type { QueryKey } from "@tanstack/react-query";
import * as Api from "#/api/Api.ts";
import { SelectControl } from "#/components/choice.tsx";
import { useContextTags } from "#/components/config.tsx";
import { TagInput } from "#/components/tag-input.tsx";

export const toolLoadingOptions = [
  {
    value: "native",
    label: "Tools in the list",
    detail: "Every tool listed by name; the harness loads them as it likes",
  },
  {
    value: "search",
    label: "Tools via search_tools",
    detail: "Only search_tools and call_tool listed, for harnesses that list every tool up front",
  },
];

export const toolLoadingHint =
  "In the list: agx hub lists every tool of your MCP servers, and the harness may still load them on demand itself. " +
  "Via search_tools: agx hub lists only search_tools and call_tool, which find and run them.";

/** The context tags of a credential's connections, as a tag box that saves each change at once. */
export function CredentialTags<A>({
  tags,
  onChange,
  invalidates,
}: {
  readonly tags: ReadonlyArray<string>;
  readonly onChange: (next: ReadonlyArray<string>) => Promise<A>;
  /** The list the credential is in, refreshed after a change. */
  readonly invalidates: QueryKey;
}) {
  const suggestions = useContextTags();
  const save = useMutation({
    mutationFn: onChange,
    meta: { error: { title: "Could not change its tags" }, invalidates: [invalidates, Api.keys.contextTags] },
  });
  return (
    <div className="grid min-w-0 basis-full gap-1">
      <TagInput
        value={save.isPending ? (save.variables ?? tags) : tags}
        suggestions={suggestions}
        onChange={(next) => save.mutate(next)}
      />
    </div>
  );
}

/** How a credential's harness gets tools, as a small select that saves at once. */
export function ToolLoadingSelect<A>({
  value,
  label,
  onChange,
  invalidates,
}: {
  readonly value: ApiToken.ToolLoading;
  readonly label: string;
  readonly onChange: (next: ApiToken.ToolLoading) => Promise<A>;
  /** The list the credential is in, refreshed after a change. */
  readonly invalidates: QueryKey;
}) {
  const save = useMutation({
    mutationFn: onChange,
    meta: { error: { title: "Could not change how it gets tools" }, invalidates: [invalidates] },
  });
  return (
    <div className="grid justify-items-end gap-1">
      <SelectControl
        size="sm"
        className="w-48"
        aria-label={`How ${label} gets tools`}
        value={save.isPending ? (save.variables ?? value) : value}
        disabled={save.isPending}
        options={toolLoadingOptions}
        onValueChange={(next) => save.mutate(next === "search" ? "search" : "native")}
      />
    </div>
  );
}
