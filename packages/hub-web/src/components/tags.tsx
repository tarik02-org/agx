/**
 * Tags in the web app: badges that show a resource's tags (agx hub's own marked, not removable), the suggestions a
 * tag field (`field.TagsField`) offers, and a filter over a list by one tag.
 */
import * as Resource from "@agx-hub/domain/Resource";
import { Sparkles } from "lucide-react";
import { ComboboxControl } from "#/components/choice.tsx";
import { tagsOf } from "#/components/config.tsx";
import { Badge } from "#/components/ui/badge.tsx";
import { cn } from "#/lib/utils.ts";

/** A resource's tags: people's, then agx hub's own (marked with a spark, explained on hover). */
export function TagBadges({
  resource,
  className,
  limit,
  auto = true,
}: {
  readonly resource: Resource.Resource;
  /** Whether agx hub's own tags show too. */
  readonly auto?: boolean;
  readonly className?: string | undefined;
  /** Show at most this many, then a count of the rest. */
  readonly limit?: number | undefined;
}) {
  const all = [
    ...resource.tags.map((tag) => ({ tag, auto: false })),
    ...(auto ? resource.autoTags : [])
      .filter((tag) => !resource.tags.includes(tag))
      .map((tag) => ({ tag, auto: true })),
  ];
  const shown = limit === undefined ? all : all.slice(0, limit);
  if (all.length === 0) {
    return null;
  }
  return (
    <span className={cn("flex min-w-0 flex-wrap items-center gap-1", className)}>
      {shown.map(({ tag, auto }) => (
        <Badge
          key={tag}
          variant="outline"
          className="max-w-56 font-mono font-normal"
          title={auto ? "Added by agx hub" : undefined}
        >
          {auto ? <Sparkles className="text-muted-foreground" /> : null}
          <span className="truncate">{tag}</span>
        </Badge>
      ))}
      {shown.length < all.length ? (
        <span className="text-xs text-muted-foreground">+{all.length - shown.length}</span>
      ) : null}
    </span>
  );
}

/** The tags resources have, to suggest while tagging another. */
export const tagSuggestions = (resources: ReadonlyArray<Resource.Resource>): ReadonlyArray<string> =>
  tagsOf(resources).map((entry) => entry.tag);

/** Filters a list by one tag (a search parameter); offers the tags of `resources`. */
export function TagFilter({
  resources,
  value,
  onChange,
}: {
  readonly resources: ReadonlyArray<Resource.Resource>;
  readonly value: string | undefined;
  readonly onChange: (tag: string | undefined) => void;
}) {
  const tags = tagsOf(resources);
  if (tags.length === 0) {
    return null;
  }
  return (
    <ComboboxControl
      aria-label="Filter by tag"
      className="sm:w-64"
      value={value ?? ""}
      onValueChange={(tag) => onChange(tag === "" ? undefined : tag)}
      placeholder="Filter by tag…"
      options={[
        { value: "", label: "All tags" },
        ...tags.map(({ tag, count, auto }) => ({
          value: tag,
          label: tag,
          detail: `${count} ${count === 1 ? "item" : "items"}${auto ? " · added by agx hub" : ""}`,
        })),
      ]}
    />
  );
}

/** Whether a resource has the tag the list is filtered by (any, without a filter). */
export const hasTag = (resource: Resource.Resource, tag: string | undefined): boolean =>
  tag === undefined || Resource.allTags(resource).includes(tag);
