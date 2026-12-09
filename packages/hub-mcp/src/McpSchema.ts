/**
 * The MCP values agx hub reads from and hands to the SDK. Only the fields agx hub uses are
 * modelled; content blocks keep every field so a hub can forward them unchanged.
 */
import * as Schema from "effect/Schema";

/** A JSON Schema object, as tools advertise for their input and output. */
export const JsonSchemaObject = Schema.Record(Schema.String, Schema.Unknown);
export type JsonSchemaObject = typeof JsonSchemaObject.Type;

/**
 * One block of tool or prompt content (`text`, `image`, `audio`, `resource_link`, `resource`).
 * Fields other than `type` pass through untouched.
 */
export const ContentBlock = Schema.StructWithRest(Schema.Struct({ type: Schema.String }), [
  Schema.Record(Schema.String, Schema.Unknown),
]);
export type ContentBlock = typeof ContentBlock.Type;

/** Arguments of a `tools/call`: a JSON object. */
export const ToolArguments = Schema.Record(Schema.String, Schema.Json);
export type ToolArguments = typeof ToolArguments.Type;

/** Hints about a tool's behaviour; clients must not trust them from untrusted servers. */
export const ToolAnnotations = Schema.Struct({
  title: Schema.optionalKey(Schema.String),
  readOnlyHint: Schema.optionalKey(Schema.Boolean),
  destructiveHint: Schema.optionalKey(Schema.Boolean),
  idempotentHint: Schema.optionalKey(Schema.Boolean),
  openWorldHint: Schema.optionalKey(Schema.Boolean),
});
export type ToolAnnotations = typeof ToolAnnotations.Type;

export const Tool = Schema.Struct({
  name: Schema.String,
  title: Schema.optional(Schema.String),
  description: Schema.optional(Schema.String),
  inputSchema: JsonSchemaObject,
  outputSchema: Schema.optional(JsonSchemaObject),
  annotations: Schema.optional(ToolAnnotations),
  _meta: Schema.optional(Schema.Record(Schema.String, Schema.Unknown)),
});
export type Tool = typeof Tool.Type;

/** One page of `tools/list`; `nextCursor` is absent on the last page. */
export const ToolsPage = Schema.Struct({
  tools: Schema.Array(Tool),
  nextCursor: Schema.optional(Schema.String),
});
export type ToolsPage = typeof ToolsPage.Type;

export const CallToolResult = Schema.Struct({
  content: Schema.Array(ContentBlock),
  structuredContent: Schema.optional(Schema.Unknown),
  isError: Schema.optional(Schema.Boolean),
  _meta: Schema.optional(Schema.Record(Schema.String, Schema.Unknown)),
});
export type CallToolResult = typeof CallToolResult.Type;

export const PromptArgument = Schema.Struct({
  name: Schema.String,
  description: Schema.optional(Schema.String),
  required: Schema.optional(Schema.Boolean),
});
export type PromptArgument = typeof PromptArgument.Type;

export const Prompt = Schema.Struct({
  name: Schema.String,
  title: Schema.optional(Schema.String),
  description: Schema.optional(Schema.String),
  arguments: Schema.optional(Schema.Array(PromptArgument)),
});
export type Prompt = typeof Prompt.Type;

export const PromptsPage = Schema.Struct({
  prompts: Schema.Array(Prompt),
  nextCursor: Schema.optional(Schema.String),
});
export type PromptsPage = typeof PromptsPage.Type;

export const Resource = Schema.Struct({
  uri: Schema.String,
  name: Schema.String,
  title: Schema.optional(Schema.String),
  description: Schema.optional(Schema.String),
  mimeType: Schema.optional(Schema.String),
});
export type Resource = typeof Resource.Type;

export const ResourcesPage = Schema.Struct({
  resources: Schema.Array(Resource),
  nextCursor: Schema.optional(Schema.String),
});
export type ResourcesPage = typeof ResourcesPage.Type;

/** A text content block. */
export const text = (value: string): ContentBlock => ({ type: "text", text: value });

/** One file of a skill's manifest in the Skills extension. */
export const SkillResourceEntry = Schema.Struct({
  uri: Schema.String,
  digest: Schema.String,
  size: Schema.Finite,
});

/** A skill entry of `skills/list` and `skills/get`. */
export const SkillEntry = Schema.Struct({
  uri: Schema.String,
  frontmatter: Schema.Record(Schema.String, Schema.Unknown),
  resources: Schema.Union([Schema.Array(SkillResourceEntry), Schema.Literal("dynamic")]),
});
export type SkillEntry = typeof SkillEntry.Type;

export const SkillListing = Schema.Struct({ skills: Schema.Array(SkillEntry) });

/** One content item of `resources/read`: text, or base64 bytes. */
export const ResourceContents = Schema.Struct({
  uri: Schema.String,
  mimeType: Schema.optional(Schema.String),
  text: Schema.optional(Schema.String),
  blob: Schema.optional(Schema.String),
});
export type ResourceContents = typeof ResourceContents.Type;

export const ReadResourceResult = Schema.Struct({ contents: Schema.Array(ResourceContents) });

/** A skill file the client read and checked against the entry's manifest (size, digest, frontmatter). */
export const VerifiedSkillFile = Schema.Struct({
  uri: Schema.String,
  text: Schema.optional(Schema.String),
  verified: Schema.Boolean,
});
export type VerifiedSkillFile = typeof VerifiedSkillFile.Type;

/** A resource template: an RFC 6570 URI template a client expands to name resources it can read. */
export const ResourceTemplate = Schema.Struct({
  uriTemplate: Schema.String,
  name: Schema.String,
  title: Schema.optional(Schema.String),
  description: Schema.optional(Schema.String),
  mimeType: Schema.optional(Schema.String),
});
export type ResourceTemplate = typeof ResourceTemplate.Type;

export const ResourceTemplatesPage = Schema.Struct({
  resourceTemplates: Schema.Array(ResourceTemplate),
  nextCursor: Schema.optional(Schema.String),
});

/** One message of a prompt: a role and one content block, kept whole so a hub forwards it unchanged. */
export const PromptMessage = Schema.Struct({
  role: Schema.Literals(["user", "assistant"]),
  content: ContentBlock,
});
export type PromptMessage = typeof PromptMessage.Type;

export const GetPromptResult = Schema.Struct({
  description: Schema.optional(Schema.String),
  messages: Schema.Array(PromptMessage),
});
export type GetPromptResult = typeof GetPromptResult.Type;

/** Values a server suggests for an argument (`completion/complete`), at most 100. */
export const Completion = Schema.Struct({
  values: Schema.Array(Schema.String),
  total: Schema.optional(Schema.Finite),
  hasMore: Schema.optional(Schema.Boolean),
});
export type Completion = typeof Completion.Type;

export const CompleteResult = Schema.Struct({ completion: Completion });

/** No suggestions. */
export const noCompletion: Completion = { values: [] };

/** What `completion/complete` asks about: a prompt by name, or a resource template by its URI template. */
export type CompletionRef =
  | { readonly type: "ref/prompt"; readonly name: string }
  | { readonly type: "ref/resource"; readonly uri: string };

/** Branches on what a completion asks about: a prompt (by name) or a resource template (by its URI template). */
export const matchCompletionRef = <A>(
  ref: CompletionRef,
  cases: { readonly prompt: (name: string) => A; readonly resource: (uri: string) => A },
): A => {
  switch (ref.type) {
    case "ref/prompt":
      return cases.prompt(ref.name);
    case "ref/resource":
      return cases.resource(ref.uri);
  }
};

/** The argument being completed and what is typed so far, with the other arguments' values as context. */
export interface CompletionArgument {
  readonly name: string;
  readonly value: string;
  readonly context: Readonly<Record<string, string>>;
}

/** Severity of a log message, as `notifications/message` carries it. */
export const LoggingLevel = Schema.Literals([
  "debug",
  "info",
  "notice",
  "warning",
  "error",
  "critical",
  "alert",
  "emergency",
]);
export type LoggingLevel = typeof LoggingLevel.Type;

/** One `notifications/message` from a server. */
export interface LogMessage {
  readonly level: LoggingLevel;
  readonly logger?: string | undefined;
  readonly data: unknown;
}

/** One `notifications/progress` of a request. */
export interface Progress {
  readonly progress: number;
  readonly total?: number | undefined;
  readonly message?: string | undefined;
}

/** Which change notifications a listener wants: a `subscriptions/listen` filter, or a 2025-era GET stream's. */
export interface ListenFilter {
  readonly toolsListChanged: boolean;
  readonly promptsListChanged: boolean;
  readonly resourcesListChanged: boolean;
  /** URIs whose `notifications/resources/updated` the listener wants. */
  readonly resourceSubscriptions: ReadonlyArray<string>;
}
