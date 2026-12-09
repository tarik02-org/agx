/**
 * A list of tags edited in one box: each tag a chip with its ×, then an "Add tag" button. The button opens a popup
 * whose first row is the search box; it lists the tags that exist, filtered by what is typed, and offers to create
 * the typed one. The box itself has no text input. What is typed becomes a tag the way `Resource.tagOf` reads it
 * (lowercased, spaces as dashes). Fixed tags (agx hub's own) show first, without ×.
 */
import * as Resource from "@agx-hub/domain/Resource";
import { Combobox as ComboboxPrimitive } from "@base-ui/react";
import * as Schema from "effect/Schema";
import { Plus, Search, Sparkles, Tag as TagIcon } from "lucide-react";
import { useState } from "react";
import { Button } from "#/components/ui/button.tsx";
import {
  Combobox,
  ComboboxChip,
  ComboboxChips,
  ComboboxContent,
  ComboboxEmpty,
  ComboboxInput,
  ComboboxItem,
  ComboboxList,
} from "#/components/ui/combobox.tsx";
import { InputGroupAddon } from "#/components/ui/input-group.tsx";
import { cn } from "#/lib/utils.ts";

const isTag = Schema.is(Resource.Tag);

export function TagInput({
  id,
  value,
  onChange,
  suggestions,
  fixed = [],
  invalid = false,
  onBlur,
  "aria-describedby": describedBy,
}: {
  readonly id?: string | undefined;
  readonly value: ReadonlyArray<string>;
  readonly onChange: (tags: ReadonlyArray<string>) => void;
  /** Tags to offer: the ones that exist elsewhere. */
  readonly suggestions: ReadonlyArray<string>;
  /** Tags shown before the editable ones, which cannot be removed here. */
  readonly fixed?: ReadonlyArray<string> | undefined;
  readonly invalid?: boolean | undefined;
  readonly onBlur?: (() => void) | undefined;
  readonly "aria-describedby"?: string | undefined;
}) {
  const [typed, setTyped] = useState("");
  const draft = Resource.tagOf(typed);
  const known = [...new Set([...value, ...suggestions])].filter((tag) => !fixed.includes(tag)).toSorted();
  const creatable = draft !== "" && isTag(draft) && !fixed.includes(draft) && !known.includes(draft);
  // Creating comes last, so Enter on a partial query picks the existing tag it matches rather than a new one.
  const items = [...known, ...(creatable ? [draft] : [])];

  return (
    <Combobox<string, true>
      multiple
      items={items}
      value={[...value]}
      inputValue={typed}
      autoHighlight
      onInputValueChange={setTyped}
      filter={(tag, query) => tag === draft || tag.includes(Resource.tagOf(query))}
      onValueChange={(next) => {
        onChange(next.filter((tag) => isTag(tag) && !fixed.includes(tag)));
        setTyped("");
      }}
      onOpenChange={(open) => {
        if (!open) {
          setTyped("");
          onBlur?.();
        }
      }}
    >
      <ComboboxChips
        aria-invalid={invalid}
        className={cn("min-h-8", invalid && "border-destructive ring-3 ring-destructive/20")}
      >
        {fixed.map((tag) => (
          <span
            key={tag}
            title="Added by agx hub; it stays"
            className="flex h-5.25 items-center gap-1 rounded-sm border border-dashed px-1.5 font-mono text-xs text-muted-foreground [&_svg]:size-3"
          >
            <Sparkles />
            {tag}
          </span>
        ))}
        {value.map((tag) => (
          <ComboboxChip key={tag} aria-label={tag} className="font-mono font-normal">
            {tag}
          </ComboboxChip>
        ))}
        {/* The primitive trigger: shadcn's adds a select's chevron, and this is a button that adds. */}
        <ComboboxPrimitive.Trigger
          id={id}
          aria-describedby={describedBy}
          render={<Button type="button" variant="ghost" size="xs" className="text-muted-foreground" />}
        >
          <Plus />
          Add tag
        </ComboboxPrimitive.Trigger>
      </ComboboxChips>
      <ComboboxContent className="w-72">
        <ComboboxInput placeholder="Find or create a tag…" aria-label="Find or create a tag" showTrigger={false}>
          <InputGroupAddon>
            <Search />
          </InputGroupAddon>
        </ComboboxInput>
        <ComboboxEmpty>A tag is letters, digits and : / . _ -</ComboboxEmpty>
        <ComboboxList>
          {(tag: string) => (
            <ComboboxItem key={tag} value={tag}>
              {tag === draft && creatable ? (
                <Plus className="text-muted-foreground" />
              ) : (
                <TagIcon className="text-muted-foreground" />
              )}
              <span className="truncate">
                {tag === draft && creatable ? (
                  <>
                    Create <span className="font-mono">{tag}</span>
                  </>
                ) : (
                  <span className="font-mono">{tag}</span>
                )}
              </span>
            </ComboboxItem>
          )}
        </ComboboxList>
      </ComboboxContent>
    </Combobox>
  );
}
