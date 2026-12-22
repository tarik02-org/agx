/**
 * A system prompt edit as its form edits it, and its preview: the form's values to the spec and back, what is wrong
 * with a patch operation, and what a harness would get from a default prompt with the edit applied.
 */
import * as SystemPrompt from "@agx-hub/domain/SystemPrompt";
import * as Edit from "agx-system-prompt/Edit";
import * as Schema from "effect/Schema";

export type OpKind = SystemPrompt.Op["op"];

/**
 * One patch operation as the form edits it: every kind's fields at once, so switching an operation's kind keeps what
 * was typed. Only the fields of `op` make the operation (`opOf`).
 */
export const OpValues = Schema.Struct({
  op: Schema.Literals(["remove_section", "replace", "insert_before", "insert_after"]),
  heading: Schema.String,
  match: Schema.String,
  with: Schema.String,
  all: Schema.Boolean,
  anchor: Schema.String,
  text: Schema.String,
});
export type OpValues = typeof OpValues.Type;

/** The fields of a system prompt edit in the resource form. */
export const fields = {
  target: SystemPrompt.Target,
  mode: SystemPrompt.Mode,
  content: Schema.String,
  // mutable: TanStack Form only offers array helpers (push, move, remove) over mutable arrays
  patch: Schema.mutable(Schema.Array(OpValues)),
  order: Schema.String,
  onMiss: SystemPrompt.OnMiss,
};
export const Values = Schema.Struct(fields);
export type Values = typeof Values.Type;

export const blank: Values = {
  target: "base",
  mode: "append",
  content: "",
  patch: [],
  order: String(SystemPrompt.defaultOrder),
  onMiss: "warn",
};

export const blankOp = (op: OpKind = "replace"): OpValues => ({
  op,
  heading: "",
  match: "",
  with: "",
  all: false,
  anchor: "",
  text: "",
});

export const opValuesOf = (op: SystemPrompt.Op): OpValues => {
  switch (op.op) {
    case "remove_section":
      return { ...blankOp(op.op), heading: op.heading };
    case "replace":
      return { ...blankOp(op.op), match: op.match, with: op.with, all: op.all === true };
    case "insert_before":
    case "insert_after":
      return { ...blankOp(op.op), anchor: op.anchor, text: op.text };
  }
};

export const opOf = (values: OpValues): SystemPrompt.Op => {
  switch (values.op) {
    case "remove_section":
      return { op: values.op, heading: values.heading };
    case "replace":
      return values.all
        ? { op: values.op, match: values.match, with: values.with, all: true }
        : { op: values.op, match: values.match, with: values.with };
    case "insert_before":
    case "insert_after":
      return { op: values.op, anchor: values.anchor, text: values.text };
  }
};

/** The field of an operation that says where it applies, which its problems are shown on. */
export const keyFieldOf = (op: OpKind): "heading" | "match" | "anchor" => keyFields[op];

const keyFields: Readonly<Record<OpKind, "heading" | "match" | "anchor">> = {
  remove_section: "heading",
  replace: "match",
  insert_before: "anchor",
  insert_after: "anchor",
};

// Not a type guard: an operation of the right shape may still break the schema's checks (a length, a heading).
const isOp: (op: SystemPrompt.Op) => boolean = Schema.is(SystemPrompt.Op);
const needleLimit = 20_000;
const insertedLimit = 200_000;

const sentence = (text: string): string => text.charAt(0).toUpperCase() + text.slice(1);

/**
 * What is wrong with an operation, by field: the engine's reason (`Edit.invalid`), then what the domain schema
 * rejects (a heading that is not one, text over its limit). Empty when the operation is well formed.
 */
export const opProblems = (values: OpValues): ReadonlyArray<readonly [field: keyof OpValues, message: string]> => {
  const op = opOf(values);
  const key = keyFieldOf(values.op);
  const invalid = Edit.invalid(op);
  if (invalid !== undefined) {
    return [[key, `${sentence(invalid)}.`]];
  }
  if (isOp(op)) {
    return [];
  }
  switch (op.op) {
    case "remove_section":
      return [["heading", "Name a Markdown heading line, such as ## Personality"]];
    case "replace":
      return op.match.length > needleLimit
        ? [["match", "Keep it under 20,000 characters"]]
        : [["with", "Keep it under 200,000 characters"]];
    case "insert_before":
    case "insert_after":
      return op.anchor.length > needleLimit
        ? [["anchor", "Keep it under 20,000 characters"]]
        : [["text", "Keep it under 200,000 characters"]];
  }
};

const isOrder = Schema.is(SystemPrompt.specFields.order);

// What agx's configuration takes as an order: an optional sign and decimal digits, not `0x10` or `1e2`.
const decimal = /^[+-]?\d+$/;

/** The form's order as a number, when it is a valid one. */
export const orderOf = (order: string): number | undefined => {
  const trimmed = order.trim();
  const value = Number(trimmed);
  return decimal.test(trimmed) && isOrder(value) ? value : undefined;
};

type FormRule = readonly [ReadonlyArray<PropertyKey>, boolean, string];

/**
 * The form's rules for a system prompt edit, in `formSchema`'s shape. Only the fields the mode shows are checked: the
 * text outside a patch, the operations in one. Saving drops the other (`specOf`), so it never blocks a save unseen.
 */
export const rules = (value: Values): ReadonlyArray<FormRule> => [
  [["order"], orderOf(value.order) !== undefined, "Use a whole number; lower comes first"],
  ...(value.mode === "patch" ? patchRules(value.patch) : textRules(value)),
];

const textRules = (value: Values): ReadonlyArray<FormRule> => [
  [
    ["content"],
    (value.mode !== "append" && value.mode !== "prepend") || value.content.trim() !== "",
    "Write the text to add",
  ],
  [["content"], value.content.length <= insertedLimit, "Keep it under 200,000 characters"],
];

const patchRules = (patch: ReadonlyArray<OpValues>): ReadonlyArray<FormRule> => [
  [["patch"], patch.length > 0, "Add an operation"],
  [["patch"], patch.length <= 100, "Use at most 100 operations"],
  ...patch.flatMap((op, index) =>
    opProblems(op).map(([field, message]): FormRule => [["patch", index, field], false, message]),
  ),
];

/** The spec the form's values save as: text only for append, prepend and replace, operations only for a patch. */
export const specOf = (values: Values): SystemPrompt.Spec => ({
  target: values.target,
  mode: values.mode,
  content: values.mode === "patch" ? "" : values.content,
  patch: values.mode === "patch" ? values.patch.map(opOf) : [],
  order: orderOf(values.order) ?? SystemPrompt.defaultOrder,
  onMiss: values.onMiss,
});

export const valuesOf = (spec: SystemPrompt.Spec): Values => ({
  target: spec.target,
  mode: spec.mode,
  content: spec.content,
  patch: spec.patch.map(opValuesOf),
  order: String(spec.order),
  onMiss: spec.onMiss,
});

/** A problem of the preview: an operation that found nothing, or one left out because it is not well formed yet. */
export interface PreviewMiss {
  /** The edit's ID; the previewed one's is `own`. */
  readonly edit: string;
  readonly own: boolean;
  /** The operation's index in its edit's patch. */
  readonly op: number;
  readonly reason: string;
  /** The edit was left out for it (`on_miss: skip`). */
  readonly skipped: boolean;
  /** The operation is not well formed, so the preview left it out. */
  readonly malformed: boolean;
}

export interface Preview {
  readonly text: string;
  readonly misses: ReadonlyArray<PreviewMiss>;
}

/**
 * `text` with the form's edit (`id`) applied, and with `others` (the other edits, by ID) when given. Operations that
 * are not well formed yet are left out and reported, so the preview follows the form as it is typed; misses keep
 * their index in the form's list.
 */
export const preview = (
  text: string,
  id: string,
  values: Values,
  others: ReadonlyArray<{ readonly id: string; readonly spec: SystemPrompt.Spec }> = [],
): Preview => {
  const spec = specOf(values);
  const patching = spec.mode === "patch";
  // The form's indexes of the operations previewed: the well-formed ones.
  const kept = patching ? values.patch.flatMap((op, index) => (opProblems(op).length === 0 ? [index] : [])) : [];
  const malformed = (patching ? values.patch : []).flatMap((op, index): ReadonlyArray<PreviewMiss> => {
    const problem = opProblems(op)[0];
    return problem === undefined
      ? []
      : [{ edit: id, own: true, op: index, reason: problem[1], skipped: false, malformed: true }];
  });
  const own = { id, spec: { ...spec, patch: values.patch.filter((_, index) => kept.includes(index)).map(opOf) } };
  const applied = SystemPrompt.preview(text, [...others.filter((other) => other.id !== id), own], values.target);
  return {
    text: applied.text,
    misses: [
      ...malformed,
      ...applied.misses.map((miss) => ({
        edit: miss.edit,
        own: miss.edit === id,
        op: miss.edit === id ? (kept[miss.op] ?? miss.op) : miss.op,
        reason: miss.reason,
        skipped: miss.skipped,
        malformed: false,
      })),
    ],
  };
};

export const targetLabels: Readonly<Record<SystemPrompt.Target, string>> = {
  base: "Harness default prompt",
  host: "Host application's additions",
};

export const targetShort: Readonly<Record<SystemPrompt.Target, string>> = {
  base: "default prompt",
  host: "host additions",
};

export const modeLabels: Readonly<Record<SystemPrompt.Mode, string>> = {
  append: "Append",
  prepend: "Prepend",
  replace: "Replace",
  patch: "Patch",
};

export const modeDetails: Readonly<Record<SystemPrompt.Mode, string>> = {
  append: "Add text after it",
  prepend: "Add text before it",
  replace: "Give text in its place",
  patch: "Remove, rewrite or insert parts",
};

export const opLabels: Readonly<Record<OpKind, string>> = {
  remove_section: "Remove section",
  replace: "Replace text",
  insert_before: "Insert before",
  insert_after: "Insert after",
};

/** A short line for an edit: what it changes and how, e.g. `default prompt · patch`. */
export const summaryOf = (spec: SystemPrompt.Spec): string => `${targetShort[spec.target]} · ${spec.mode}`;
