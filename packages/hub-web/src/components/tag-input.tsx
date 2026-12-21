/**
 * A list of tags edited in one box: each tag a chip with its ×, then an "Add tag" button. The button opens a popup
 * whose first row is the search box; it lists the tags that exist, filtered by what is typed, and offers to create
 * the typed one. The box itself has no text input. What is typed becomes a tag through `normalize`, by default the
 * way `Resource.labelOf` reads it (lowercased, spaces as dashes). Fixed tags (agx hub's own) show first, without ×.
 */
import * as Resource from "@agx-hub/domain/Resource";
import { Combobox as ComboboxPrimitive } from "@base-ui/react";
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
import { cn } from "cn";

export function TagInput({
  id,
  value,
  onChange,
  suggestions,
  fixed = [],
  noun = "label",
  normalize = Resource.labelOf,
  isValid = Resource.isLabel,
  rules = "A label is letters, digits and : / . _ -",
  emptyHint,
  invalid = false,
  onBlur,
  "aria-describedby": describedBy,
}: {
  readonly id?: string | undefined;
  readonly value: ReadonlyArray<string>;
  readonly onChange: (values: ReadonlyArray<string>) => void;
  /** Values to offer: the ones that exist elsewhere. */
  readonly suggestions: ReadonlyArray<string>;
  /** Values shown before the editable ones, which cannot be removed here. */
  readonly fixed?: ReadonlyArray<string> | undefined;
  /** What kind of token this box edits ("label" for resource labels, "signal" for context signals). */
  readonly noun?: "label" | "signal" | "scope" | undefined;
  /** The token typed text becomes. */
  readonly normalize?: ((typed: string) => string) | undefined;
  readonly isValid?: ((token: string) => boolean) | undefined;
  /** What a valid token is, shown when the query matches nothing that can be added. */
  readonly rules?: string | undefined;
  /** Shown in the box while it holds no tokens: what no tokens means. */
  readonly emptyHint?: string | undefined;
  readonly invalid?: boolean | undefined;
  readonly onBlur?: (() => void) | undefined;
  readonly "aria-describedby"?: string | undefined;
}) {
  const [typed, setTyped] = useState("");
  const draft = normalize(typed);
  const known = [...new Set([...value, ...suggestions])].filter((item) => !fixed.includes(item)).toSorted();
  const creatable = draft !== "" && isValid(draft) && !fixed.includes(draft) && !known.includes(draft);
  // Creating comes last, so Enter on a partial query picks the existing item it matches rather than a new one.
  const items = [...known, ...(creatable ? [draft] : [])];

  return (
    <Combobox<string, true>
      multiple
      items={items}
      value={[...value]}
      inputValue={typed}
      autoHighlight
      onInputValueChange={setTyped}
      filter={(item, query) => item === draft || item.includes(normalize(query))}
      onValueChange={(next) => {
        onChange(next.filter((item) => isValid(item) && !fixed.includes(item)));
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
        {emptyHint !== undefined && fixed.length === 0 && value.length === 0 ? (
          <span className="px-1 font-mono text-sm text-muted-foreground">{emptyHint}</span>
        ) : null}
        {/* The primitive trigger: shadcn's adds a select's chevron, and this is a button that adds. */}
        <ComboboxPrimitive.Trigger
          id={id}
          aria-describedby={describedBy}
          render={<Button type="button" variant="ghost" size="xs" className="text-muted-foreground" />}
        >
          <Plus />
          Add {noun}
        </ComboboxPrimitive.Trigger>
      </ComboboxChips>
      <ComboboxContent className="w-72">
        <ComboboxInput
          placeholder={`Find or create a ${noun}…`}
          aria-label={`Find or create a ${noun}`}
          showTrigger={false}
        >
          <InputGroupAddon>
            <Search />
          </InputGroupAddon>
        </ComboboxInput>
        <ComboboxEmpty>{rules}</ComboboxEmpty>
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
