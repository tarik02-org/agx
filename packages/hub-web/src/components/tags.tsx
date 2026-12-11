/**
 * Resource labels in the web app: badges that show a resource's labels (agx hub's own marked, not removable), the
 * suggestions a label field (`field.TagsField`) offers, and a filter over a list by one label.
 */
import * as Resource from "@agx-hub/domain/Resource";
import { Sparkles } from "lucide-react";
import { ComboboxControl } from "#/components/choice.tsx";
import { labelsOf } from "#/components/config.tsx";
import { Badge } from "#/components/ui/badge.tsx";
import { cn } from "cn";

/** A resource's labels: people's, then agx hub's own (marked with a spark, explained on hover). */
export function TagBadges({
  resource,
  className,
  limit,
  auto = true,
}: {
  readonly resource: Resource.Resource;
  /** Whether agx hub's own labels show too. */
  readonly auto?: boolean;
  readonly className?: string | undefined;
  /** Show at most this many, then a count of the rest. */
  readonly limit?: number | undefined;
}) {
  const all = [
    ...resource.labels.map((label) => ({ label, auto: false })),
    ...(auto ? resource.autoLabels : [])
      .filter((label) => !resource.labels.includes(label))
      .map((label) => ({ label, auto: true })),
  ];
  const shown = limit === undefined ? all : all.slice(0, limit);
  if (all.length === 0) {
    return null;
  }
  return (
    <span className={cn("flex min-w-0 flex-wrap items-center gap-1", className)}>
      {shown.map(({ label, auto }) => (
        <Badge
          key={label}
          variant="outline"
          className="max-w-56 font-mono font-normal"
          title={auto ? "Added by agx hub" : undefined}
        >
          {auto ? <Sparkles className="text-muted-foreground" /> : null}
          <span className="truncate">{label}</span>
        </Badge>
      ))}
      {shown.length < all.length ? (
        <span className="text-xs text-muted-foreground">+{all.length - shown.length}</span>
      ) : null}
    </span>
  );
}

/** The labels resources have, to suggest while labeling another. */
export const tagSuggestions = (resources: ReadonlyArray<Resource.Resource>): ReadonlyArray<string> =>
  labelsOf(resources).map((entry) => entry.label);

/** Filters a list by one label (a search parameter); offers the labels of `resources`. */
export function TagFilter({
  resources,
  value,
  onChange,
}: {
  readonly resources: ReadonlyArray<Resource.Resource>;
  readonly value: string | undefined;
  readonly onChange: (label: string | undefined) => void;
}) {
  const labels = labelsOf(resources);
  if (labels.length === 0) {
    return null;
  }
  return (
    <ComboboxControl
      aria-label="Filter by label"
      className="sm:w-64"
      value={value ?? ""}
      onValueChange={(label) => onChange(label === "" ? undefined : label)}
      placeholder="Filter by label…"
      options={[
        { value: "", label: "All labels" },
        ...labels.map(({ label, count, auto }) => ({
          value: label,
          label,
          detail: `${count} ${count === 1 ? "item" : "items"}${auto ? " · added by agx hub" : ""}`,
        })),
      ]}
    />
  );
}

/** Whether a resource has the label the list is filtered by (any, without a filter). */
export const hasTag = (resource: Resource.Resource, label: string | undefined): boolean =>
  label === undefined || Resource.allLabels(resource).includes(label);
