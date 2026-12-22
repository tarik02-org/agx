import * as Edit from "agx-system-prompt/Edit";
import * as Schema from "effect/Schema";
import * as Harness from "./Harness.ts";

/**
 * System prompt edits: a `SystemPrompt` resource appends to, prepends to, replaces or patches a harness's default
 * system prompt (`base`) or the text a host application adds to it (`host`). agx launchers apply them; harnesses that
 * connect to agx hub directly do not. Launchers push the default prompts they capture, which the web app previews
 * edits against.
 */

export const Target = Schema.Literals(["base", "host"]);
export type Target = typeof Target.Type;

export const Mode = Schema.Literals(["append", "prepend", "replace", "patch"]);
export type Mode = typeof Mode.Type;

export const OnMiss = Schema.Literals(["warn", "skip"]);
export type OnMiss = typeof OnMiss.Type;

const Needle = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(20_000));
const Inserted = Schema.String.check(Schema.isMaxLength(200_000));

/** One patch operation, as agx's `internal/sysprompt` and `agx-system-prompt` read it. Matching is literal. */
export const Op = Schema.Union([
  Schema.Struct({
    op: Schema.Literal("remove_section"),
    heading: Schema.String.check(
      Schema.isPattern(/^[ \t]*#{1,6}([ \t].*)?$/, { message: "Name a Markdown heading line, such as ## Personality" }),
    ),
  }),
  Schema.Struct({
    op: Schema.Literal("replace"),
    match: Needle,
    with: Inserted,
    all: Schema.optionalKey(Schema.Boolean),
  }),
  Schema.Struct({ op: Schema.Literals(["insert_before", "insert_after"]), anchor: Needle, text: Inserted }),
]);
export type Op = typeof Op.Type;

/** The fields of a `SystemPrompt` resource's spec (`Resource.ResourceSpec`). */
export const specFields = {
  target: Target,
  mode: Mode,
  /** What append, prepend and replace use; empty for a patch. */
  content: Schema.String.check(Schema.isMaxLength(200_000)),
  patch: Schema.Array(Op).check(Schema.isMaxLength(100)),
  /** Sorts the edits of one target, lower first, then by ID. */
  order: Schema.Int.check(Schema.isBetween({ minimum: -1_000_000, maximum: 1_000_000 })),
  onMiss: OnMiss,
};

export interface Spec {
  readonly target: Target;
  readonly mode: Mode;
  readonly content: string;
  readonly patch: ReadonlyArray<Op>;
  readonly order: number;
  readonly onMiss: OnMiss;
}

export const defaultOrder = 500;

/** A resource's spec as the edit agx applies. */
export const toEdit = (id: string, spec: Spec): Edit.Edit => ({
  id,
  target: spec.target,
  mode: spec.mode,
  text: spec.content,
  patch: spec.patch,
  order: spec.order,
  on_miss: spec.onMiss,
});

/** The edit as agx reads it from `servedUri`: snake_case, like its configuration. */
export const ServedEdit = Schema.Struct({
  id: Schema.String,
  name: Schema.String,
  target: Target,
  mode: Mode,
  text: Schema.String,
  patch: Schema.Array(Op),
  order: Schema.Int,
  on_miss: OnMiss,
});
export type ServedEdit = typeof ServedEdit.Type;

/** The body of `servedUri`: the session's selected edits, in no particular order. */
export const Served = Schema.Struct({ edits: Schema.Array(ServedEdit) });
export type Served = typeof Served.Type;

/** The MCP resource agx launchers read a launch's edits from. */
export const servedUri = "agx-hub://system-prompts";

/**
 * The header agx's own sessions send (value `1`) to see `servedUri` and the `putToolName` tool; harness sessions do
 * not, so neither shows up among their resources and tools.
 */
export const launcherHeader = "x-agx-system-prompts";

/** The tool agx launchers push a captured default prompt with. */
export const putToolName = "hub_put_system_prompt";

const Version = Schema.Trimmed.check(Schema.isMinLength(1), Schema.isMaxLength(64));
const Model = Schema.Trimmed.check(Schema.isMinLength(1), Schema.isMaxLength(128));

/**
 * What a launcher pushes: the default prompt of one harness version and model, as the harness sent it to its model.
 * Captured with the harness's machine-specific sections left out, so it names no user's paths.
 */
export const CapturedInput = Schema.Struct({
  harness: Harness.HarnessName,
  version: Version,
  model: Model,
  text: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(400_000)),
});
export type CapturedInput = typeof CapturedInput.Type;

export const CapturedId = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(64)).pipe(
  Schema.brand("CapturedPromptId"),
);
export type CapturedId = typeof CapturedId.Type;

/** A captured default prompt as the web app lists it; one per harness, version and model in an organization. */
export const CapturedSummary = Schema.Struct({
  id: CapturedId,
  harness: Harness.HarnessName,
  version: Schema.String,
  model: Schema.String,
  /** SHA-256 of the text, hex. */
  digest: Schema.String,
  length: Schema.Int,
  capturedAt: Schema.DateTimeUtcFromString,
});
export type CapturedSummary = typeof CapturedSummary.Type;

export const Captured = Schema.Struct({ ...CapturedSummary.fields, text: Schema.String });
export type Captured = typeof Captured.Type;

export class CapturedNotFound extends Schema.TaggedError<CapturedNotFound>()(
  "CapturedNotFound",
  { id: CapturedId },
  { httpApiStatus: 404 },
) {}

/** The prompt a harness gets from `text` with `edits` of `target` applied, and the operations that found nothing. */
export const preview = (
  text: string,
  edits: ReadonlyArray<{ readonly id: string; readonly spec: Spec }>,
  target: Target,
): Edit.Applied =>
  Edit.apply(
    text,
    Edit.forTarget(
      edits.map(({ id, spec }) => toEdit(id, spec)),
      target,
    ),
  );
