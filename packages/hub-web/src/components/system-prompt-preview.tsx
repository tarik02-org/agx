/**
 * What a system prompt edit does, as it is edited: a default prompt an agx launcher captured (for the harness's
 * default) or text pasted in (for a host's additions), with the edit applied, as a diff, and the operations that
 * found nothing.
 */
import * as Resource from "@agx-hub/domain/Resource";
import * as SystemPrompt from "@agx-hub/domain/SystemPrompt";
import { useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import * as Schema from "effect/Schema";
import { TriangleAlert } from "lucide-react";
import { useDeferredValue, useId, useMemo, useState } from "react";
import type { ReactNode } from "react";
import * as Api from "#/api/Api.ts";
import { ComboboxControl } from "#/components/choice.tsx";
import { requestOf } from "#/components/context-picker.tsx";
import { LoadAlert } from "#/components/errors.tsx";
import { CodeEditor, TextDiff } from "#/components/lazy-code.tsx";
import { formatDate, Loading } from "#/components/page.tsx";
import * as Edits from "#/components/system-prompt-edit.ts";
import type { PreviewMiss } from "#/components/system-prompt-edit.ts";
import { Card } from "#/components/ui/card.tsx";
import { Switch } from "#/components/ui/switch.tsx";
import { cn } from "cn";

/** The preview's choices, kept in the page's search: the captured prompt, and whether the user's other edits apply. */
export const PreviewSearch = Schema.Struct({
  /** The captured default prompt previewed against; the newest when absent. */
  captured: Schema.optional(SystemPrompt.CapturedId),
  /** Whether the other edits on for the user apply too, in their order. */
  others: Schema.optional(Schema.Boolean),
});
export type PreviewSearch = typeof PreviewSearch.Type;

/** A captured prompt's line in a picker: harness and version, model, when. */
export const capturedLabel = (captured: SystemPrompt.CapturedSummary) => ({
  value: captured.id,
  label: `${captured.harness} ${captured.version} · ${captured.model}`,
  detail: `Captured ${formatDate(captured.capturedAt)}`,
});

export const newestFirst = (a: SystemPrompt.CapturedSummary, b: SystemPrompt.CapturedSummary): number =>
  b.capturedAt.epochMilliseconds - a.capturedAt.epochMilliseconds;

export function SystemPromptPreview({
  resourceId,
  values,
  search,
  onSearch,
}: {
  /** The edit's ID; a new one's may still be empty. */
  readonly resourceId: string;
  readonly values: Edits.Values;
  readonly search: PreviewSearch;
  readonly onSearch: (patch: PreviewSearch) => void;
}) {
  // The diff of a long prompt takes a moment; typing goes first.
  const deferred = useDeferredValue(values);
  const id = resourceId === "" ? "this" : resourceId;
  const withOthers = search.others === true;
  const selection = useQuery({ ...Api.selection(requestOf({}, [])), enabled: withOthers });
  const others = useMemo(
    () =>
      withOthers
        ? (selection.data?.selected ?? []).flatMap((entry) =>
            Resource.ResourceSpec.guards.SystemPrompt(entry.resource.spec) && entry.resource.id !== resourceId
              ? [{ id: entry.resource.id, spec: entry.resource.spec }]
              : [],
          )
        : [],
    [withOthers, selection.data, resourceId],
  );
  const switchId = useId();

  return (
    <section className="grid min-w-0 gap-3">
      <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
        <h2 className="text-sm font-medium">Preview</h2>
        <label htmlFor={switchId} className="ml-auto flex items-center gap-2 text-sm">
          <Switch
            id={switchId}
            size="sm"
            checked={withOthers}
            onCheckedChange={(checked) => onSearch({ ...search, others: checked ? true : undefined })}
          />
          With my other edits of this target
        </label>
      </div>
      {withOthers ? <LoadAlert query={selection} what="your other edits" /> : null}
      {deferred.target === "base" ? (
        <BasePreview id={id} values={deferred} others={others} search={search} onSearch={onSearch} />
      ) : (
        <HostPreview id={id} values={deferred} others={others} />
      )}
    </section>
  );
}

type Others = ReadonlyArray<{ readonly id: string; readonly spec: SystemPrompt.Spec }>;

function BasePreview({
  id,
  values,
  others,
  search,
  onSearch,
}: {
  readonly id: string;
  readonly values: Edits.Values;
  readonly others: Others;
  readonly search: PreviewSearch;
  readonly onSearch: (patch: PreviewSearch) => void;
}) {
  const list = useQuery(Api.capturedPrompts);
  const captured = (list.data ?? []).toSorted(newestFirst);
  const chosen = captured.find((candidate) => candidate.id === search.captured) ?? captured[0];
  const text = useQuery({
    ...Api.capturedPromptText(chosen ?? { id: SystemPrompt.CapturedId.make("none"), digest: "" }),
    enabled: chosen !== undefined,
  });

  if (list.isPending) {
    return <Loading />;
  }
  if (list.isError) {
    return <LoadAlert query={list} what="the captured prompts" />;
  }
  if (chosen === undefined) {
    return (
      <p className="rounded-lg border border-dashed px-4 py-6 text-sm text-muted-foreground">
        No default prompt captured yet. agx launchers capture the default prompt of a harness version and model when
        they launch it with agx hub connected; it shows up here to preview against.
      </p>
    );
  }
  return (
    <>
      <PreviewBody
        name={`${chosen.harness}-${chosen.version}.md`}
        before={text.data?.text}
        id={id}
        values={values}
        others={others}
        toolbar={
          <ComboboxControl
            size="sm"
            className="w-auto max-w-full min-w-0 text-xs"
            aria-label="Captured default prompt"
            searchPlaceholder="Search captured prompts"
            value={chosen.id}
            onValueChange={(value) =>
              onSearch({ ...search, captured: value === "" ? undefined : SystemPrompt.CapturedId.make(value) })
            }
            options={captured.map(capturedLabel)}
          />
        }
      />
      <LoadAlert query={text} what="the captured prompt" />
      <p className="text-xs text-muted-foreground">
        <Link to="/system-prompts/captured" className="underline underline-offset-2">
          Captured default prompts
        </Link>{" "}
        lists every harness version and model agx launchers pushed.
      </p>
    </>
  );
}

function HostPreview({
  id,
  values,
  others,
}: {
  readonly id: string;
  readonly values: Edits.Values;
  readonly others: Others;
}) {
  // Pasted text: nothing a URL could hold, and gone with the page.
  const [pasted, setPasted] = useState("");
  return (
    <>
      <div className="grid gap-1.5">
        <span className="text-xs text-muted-foreground">
          agx hub keeps no host&apos;s text: paste what the host application adds (its appended system prompt or
          developer instructions) to see the edit applied.
        </span>
        <CodeEditor
          path="host.md"
          prose
          value={pasted}
          onChange={setPasted}
          placeholder="Paste the host's text here…"
          className="[&_.cm-editor]:max-h-64 [&_.cm-editor]:min-h-24"
        />
      </div>
      <PreviewBody name="host.md" before={pasted} id={id} values={values} others={others} />
    </>
  );
}

function PreviewBody({
  name,
  before,
  id,
  values,
  others,
  toolbar,
}: {
  readonly name: string;
  /** The text edited; `undefined` while it loads. */
  readonly before: string | undefined;
  readonly id: string;
  readonly values: Edits.Values;
  readonly others: Others;
  readonly toolbar?: ReactNode;
}) {
  const result = useMemo(
    () => (before === undefined ? undefined : Edits.preview(before, id, values, others)),
    [before, id, values, others],
  );
  return (
    <>
      {result === undefined || result.misses.length === 0 ? null : <Misses misses={result.misses} />}
      <Card className="min-w-0 gap-0 overflow-hidden py-0">
        <div className="flex min-h-10 flex-wrap items-center gap-2 border-b bg-muted/40 px-3 py-1.5">
          {toolbar ?? <span className="font-mono text-xs text-muted-foreground">{name}</span>}
          {result === undefined ? null : (
            <span className="ml-auto text-xs text-muted-foreground tabular-nums">
              {before?.length.toLocaleString()} → {result.text.length.toLocaleString()} characters
            </span>
          )}
        </div>
        {result === undefined || before === undefined ? (
          <Loading />
        ) : (
          <TextDiff name={name} before={before} after={result.text} empty="The edit changes nothing here." />
        )}
      </Card>
    </>
  );
}

const missText = (miss: PreviewMiss): string =>
  `${miss.own ? "" : `${miss.edit}, `}operation ${miss.op + 1}: ${miss.reason}${
    miss.malformed ? " (left out of the preview)" : miss.skipped ? "; the whole edit is left out (on miss: skip)" : ""
  }`;

function Misses({ misses }: { readonly misses: ReadonlyArray<PreviewMiss> }) {
  return (
    <div
      role="status"
      className="grid gap-1 rounded-lg border border-amber-500/40 bg-amber-500/8 px-3 py-2 text-sm text-amber-800 dark:text-amber-300"
    >
      <span className="flex items-center gap-2 font-medium">
        <TriangleAlert className="size-4 shrink-0" />
        {misses.length === 1 ? "An operation does not apply" : `${misses.length} operations do not apply`}
      </span>
      <ul className="grid gap-0.5 pl-6 text-xs">
        {misses.map((miss) => (
          <li key={`${miss.edit}-${miss.op}`} className={cn("wrap-break-word", miss.malformed && "italic")}>
            {missText(miss)}
          </li>
        ))}
      </ul>
    </div>
  );
}
