/**
 * System prompt edits: append, prepend, replace or patch the harness's own default prompt (the base) or the text a
 * host adds to it. agx's `internal/sysprompt` implements the same rules; both pass `test/cases.json`.
 *
 * Plain TypeScript with no dependencies, so OpenCode's plugin, built on OpenCode's Effect, and agx hub share it.
 */

/** The text an edit changes: the harness's default prompt, or what a host application adds. */
export type Target = "base" | "host";

export type Mode = "append" | "prepend" | "replace" | "patch";

/** On a patch operation that finds nothing: `warn` skips it and applies the rest, `skip` leaves the edit out. */
export type OnMiss = "warn" | "skip";

/** One patch operation. Matching is literal and case-sensitive. */
export type Op =
  /** Removes the section headed by this Markdown heading line, through the line before the next heading of its level or higher outside code fences. */
  | { readonly op: "remove_section"; readonly heading: string }
  /** Replaces the first occurrence of `match`, or each one with `all`. */
  | { readonly op: "replace"; readonly match: string; readonly with: string; readonly all?: boolean | undefined }
  /** Inserts `text` exactly before or after the first occurrence of `anchor`, adding no separator. */
  | { readonly op: "insert_before" | "insert_after"; readonly anchor: string; readonly text: string };

export interface Edit {
  readonly id: string;
  readonly target: Target;
  readonly mode: Mode;
  /** What append, prepend and replace use. */
  readonly text?: string | undefined;
  readonly patch?: ReadonlyArray<Op> | undefined;
  /** Sorts the edits of one target, lower first, then by ID. */
  readonly order?: number | undefined;
  readonly on_miss?: OnMiss | undefined;
}

/** A patch operation that found nothing to change; `skipped` when its edit was left out for it. */
export interface Miss {
  readonly edit: string;
  /** The operation's index in the edit's patch. */
  readonly op: number;
  readonly skipped: boolean;
  readonly reason: string;
}

export interface Applied {
  readonly text: string;
  readonly misses: ReadonlyArray<Miss>;
}

/** The edits of `target`, in the order they apply. */
export const forTarget = (edits: ReadonlyArray<Edit>, target: Target): ReadonlyArray<Edit> =>
  edits
    .filter((edit) => edit.target === target)
    .toSorted((a, b) => (a.order ?? 0) - (b.order ?? 0) || compare(a.id, b.id));

/** Applies `edits` to `text` in their order. Append and prepend join with a blank line, unless one side is empty. */
export const apply = (text: string, edits: ReadonlyArray<Edit>): Applied => {
  const misses: Array<Miss> = [];
  let current = text;
  for (const edit of edits) {
    switch (edit.mode) {
      case "append":
        current = join(current, edit.text ?? "");
        break;
      case "prepend":
        current = join(edit.text ?? "", current);
        break;
      case "replace":
        current = edit.text ?? "";
        break;
      case "patch": {
        const patched = patch(current, edit);
        misses.push(...patched.misses);
        if (edit.on_miss !== "skip" || patched.misses.length === 0) {
          current = patched.text;
        }
        break;
      }
    }
  }
  return { text: current, misses };
};

/** Why an operation is malformed, or `undefined` when it is not. */
export const invalid = (op: Op): string | undefined => {
  switch (op.op) {
    case "remove_section":
      return level(trim(op.heading)) === 0 ? `heading "${op.heading}" is not a Markdown heading` : undefined;
    case "replace":
      return op.match === "" ? "match is empty" : undefined;
    case "insert_before":
    case "insert_after":
      return op.anchor === "" ? "anchor is empty" : undefined;
  }
};

// Code unit order, as Go's strings.Compare orders the same IDs (ASCII).
const compare = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

/** One blank line between `a` and `b`, whatever line breaks they end or start with. */
const join = (a: string, b: string): string =>
  a === "" ? b : b === "" ? a : `${a.replace(/[\r\n]+$/, "")}\n\n${b.replace(/^[\r\n]+/, "")}`;

/** The ASCII blanks around a line stripped, as Go's engine does: Unicode's notion of space differs between them. */
const trim = (line: string): string => line.replaceAll(/^[ \t\r\n]+|[ \t\r\n]+$/g, "");

const patch = (text: string, edit: Edit): Applied => {
  const misses: Array<Miss> = [];
  let current = text;
  (edit.patch ?? []).forEach((op, index) => {
    const next = applyOp(current, op);
    if (next === undefined) {
      misses.push({ edit: edit.id, op: index, skipped: edit.on_miss === "skip", reason: reason(op) });
    } else {
      current = next;
    }
  });
  return { text: current, misses };
};

const reason = (op: Op): string => {
  switch (op.op) {
    case "remove_section":
      return `found no heading "${trim(op.heading)}"`;
    case "replace":
      return `found no "${op.match}"`;
    case "insert_before":
    case "insert_after":
      return `found no anchor "${op.anchor}"`;
  }
};

const applyOp = (text: string, op: Op): string | undefined => {
  switch (op.op) {
    case "remove_section":
      return removeSection(text, trim(op.heading));
    case "replace":
      if (!text.includes(op.match)) {
        return undefined;
      }
      return op.all === true ? text.split(op.match).join(op.with) : text.replace(op.match, () => op.with);
    case "insert_before":
    case "insert_after": {
      const found = text.indexOf(op.anchor);
      if (found < 0) {
        return undefined;
      }
      const at = op.op === "insert_after" ? found + op.anchor.length : found;
      return text.slice(0, at) + op.text + text.slice(at);
    }
  }
};

const removeSection = (text: string, heading: string): string | undefined => {
  const want = level(heading);
  const lines = text.match(/[^\n]*\n|[^\n]+$/g) ?? [];
  let start = -1;
  let end = lines.length;
  let fence = "";
  for (const [index, line] of lines.entries()) {
    const trimmed = trim(line);
    const found = fenceOf(trimmed);
    if (found !== "") {
      if (fence === "") {
        fence = found;
      } else if (trimmed.startsWith(fence) && trimmed.replaceAll(fence.charAt(0), "") === "") {
        fence = "";
      }
      continue;
    }
    if (fence !== "") {
      continue;
    }
    if (start < 0) {
      if (trimmed === heading) {
        start = index;
      }
      continue;
    }
    const headingLevel = level(trimmed);
    if (headingLevel > 0 && headingLevel <= want) {
      end = index;
      break;
    }
  }
  if (start < 0) {
    return undefined;
  }
  return [...lines.slice(0, start), ...lines.slice(end)].join("");
};

/** The level of a Markdown ATX heading line, 0 for any other line. */
const level = (line: string): number => {
  const hashes = /^#{1,6}(?=[ \t]|$)/.exec(line);
  return hashes === null ? 0 : hashes[0].length;
};

/** The fence a code fence line opens or closes with, empty for any other line. */
const fenceOf = (line: string): string => /^(`{3,}|~{3,})/.exec(line)?.[1] ?? "";
