/** The management tools' parameters, as agents send them, and the pure parsing and describing of them. */
import * as Bundle from "@agx-hub/domain/Bundle";
import * as ContextSignal from "@agx-hub/domain/ContextSignal";
import type * as Credential from "@agx-hub/domain/Credential";
import * as NamedContext from "@agx-hub/domain/NamedContext";
import * as Resource from "@agx-hub/domain/Resource";
import * as Rule from "@agx-hub/domain/Rule";
import * as Selection from "@agx-hub/domain/Selection";
import type * as Session from "@agx-hub/domain/Session";
import * as Skill from "@agx-hub/domain/Skill";
import * as Team from "@agx-hub/domain/Team";
import * as McpError from "@agx-hub/mcp/McpError";
import * as Effect from "effect/Effect";
import * as Glob from "effect/Glob";
import * as Predicate from "effect/Predicate";
import * as Schema from "effect/Schema";
import * as SelectionEngine from "./SelectionEngine.ts";

const decodeJson = Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Json));
const decodeResourceSpec = Schema.decodeUnknownEffect(Resource.ResourceSpec);

/** A domain value as JSON, through its schema (dates become ISO strings). */
export const toJson = <S extends Schema.Codec<unknown, unknown>>(schema: S) => {
  const encode = Schema.encodeUnknownEffect(Schema.fromJsonString(schema));
  return (value: S["Type"]): Effect.Effect<Schema.Json, Schema.SchemaError> =>
    encode(value).pipe(Effect.flatMap(decodeJson));
};

const snakeKey = (key: string): string => key.replaceAll(/[A-Z]/g, (letter) => `_${letter.toLowerCase()}`);

const camelKey = (key: string): string =>
  key.startsWith("_") ? key : key.replaceAll(/_([a-z0-9])/g, (_match, letter: string) => letter.toUpperCase());

const renameKeys =
  (rename: (key: string) => string) =>
  (json: Schema.Json): Schema.Json => {
    if (Array.isArray(json)) {
      return json.map(renameKeys(rename));
    }
    if (!isJsonObject(json)) {
      return json;
    }
    return Object.fromEntries(
      Object.entries(json).map(([key, value]) => [rename(key), key === "tools" ? value : renameKeys(rename)(value)]),
    );
  };

export const snakeCase = renameKeys(snakeKey);

export const toSnakeJson = <S extends Schema.Codec<unknown, unknown>>(schema: S) => {
  const json = toJson(schema);
  return (value: S["Type"]) => Effect.map(json(value), snakeCase);
};

export const Limit = Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 200 }));
export const Offset = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0));

export const ListKind = Schema.Literals([
  "resource",
  "server",
  "skill",
  "instructions",
  "prompt",
  "system_prompt",
  "bundle",
  "context",
  "rule",
  "skill_source",
  "connection",
  "credential",
  "team",
  "client",
]);
export type ListKind = typeof ListKind.Type;

export const resourceKinds: Partial<Record<ListKind, Resource.ResourceKind>> = {
  server: "mcp_server",
  skill: "skill",
  instructions: "instructions",
  prompt: "prompt",
  system_prompt: "system_prompt",
};

export const ListParameters = Schema.Struct({
  kind: Schema.optionalKey(ListKind.annotate({ description: "What to list; resource (every kind) when left out" })),
  label: Schema.optionalKey(Resource.Label.annotate({ description: "Only resources with this label" })),
  query: Schema.optionalKey(
    Schema.String.annotate({ description: "Words to look for in IDs, names and descriptions" }),
  ),
  limit: Schema.optionalKey(Limit.annotate({ description: "At most this many items; default 50" })),
  offset: Schema.optionalKey(Offset.annotate({ description: "Skip this many; pass next_offset to page" })),
});

export const GetKind = Schema.Literals([
  "resource",
  "bundle",
  "context",
  "rule",
  "skill_source",
  "skill",
  "connection",
]);
export type GetKind = typeof GetKind.Type;

export const GetParameters = Schema.Struct({
  kind: Schema.optionalKey(GetKind.annotate({ description: "What `id` names; resource when left out" })),
  id: Schema.String.annotate({
    description: "The ID; a skill is <source id>/<skill name>, a connection its server's resource ID",
  }),
});

/**
 * A bundle item or rule target, as a model writes one: exactly one of resource, bundle and label, and with a resource
 * optionally the connection its server is used with.
 */
export const TargetInput = Schema.Struct({
  resource: Schema.optionalKey(Resource.ResourceId),
  connection: Schema.optionalKey(
    Resource.ConnectionName.annotate({
      description: "With resource: which of your connections to the server to use; default when left out",
    }),
  ),
  bundle: Schema.optionalKey(Bundle.BundleId),
  label: Schema.optionalKey(Resource.Label),
});
export type TargetInput = typeof TargetInput.Type;

export const Owner = Schema.Literals(["me", "team", "org"]);
export type Owner = typeof Owner.Type;

/** One value or several, as a model writes a condition. */
export const OneOrMore = Schema.Union([Schema.String, Schema.Array(Schema.String)]);
export type OneOrMore = typeof OneOrMore.Type;

export const ClauseInput = Schema.Struct({
  signals: Schema.optionalKey(
    OneOrMore.annotate({
      description:
        "Context signals: harness:<name> (harness:this), client:<slug> (client:this), client signals, and request " +
        "signals (project:foo). Signals sharing a key (before :) match if any does; different keys must all match",
    }),
  ),
  path: Schema.optionalKey(
    OneOrMore.annotate({ description: 'Path globs, e.g. /home/me/work/*; "here" for this context\'s path' }),
  ),
  git_remote: Schema.optionalKey(
    OneOrMore.annotate({ description: 'Remote globs, e.g. github.com/org/*; "here" for this context\'s remote' }),
  ),
});
export type ClauseInput = typeof ClauseInput.Type;

export const WhenInput = Schema.Union([
  Schema.Literal("here").annotate({
    description: "This connection's context: the path or Git remote set with hub_set_context",
  }),
  ClauseInput,
]);
export type WhenInput = typeof WhenInput.Type;

export const EnableAt = Schema.Literals(["me", "client", "none"]);
export type EnableAt = typeof EnableAt.Type;

export const JsonRecord = Schema.Record(Schema.String, Schema.Json);
export const isJsonObject = Schema.is(JsonRecord);
export const isContextSignal = Schema.is(ContextSignal.ContextSignal);

export const Change = Schema.Union([
  Schema.Struct({
    op: Schema.Literal("create_resource"),
    id: Resource.ResourceId,
    name: Resource.DisplayName,
    description: Schema.optionalKey(Resource.Description),
    spec: JsonRecord,
    labels: Schema.optionalKey(Resource.Labels),
    message: Schema.optionalKey(Resource.VersionMessage),
    organization: Schema.optionalKey(Schema.Boolean),
    enable: Schema.optionalKey(EnableAt),
  }),
  Schema.Struct({
    op: Schema.Literal("update_resource"),
    id: Resource.ResourceId,
    name: Schema.optionalKey(Resource.DisplayName),
    description: Schema.optionalKey(Resource.Description),
    spec: Schema.optionalKey(JsonRecord),
    labels: Schema.optionalKey(Resource.Labels),
    message: Schema.optionalKey(Resource.VersionMessage),
  }),
  Schema.Struct({ op: Schema.Literal("delete_resource"), id: Resource.ResourceId }),
  Schema.Struct({
    op: Schema.Literal("label"),
    id: Resource.ResourceId,
    add: Schema.optionalKey(Resource.Labels),
    remove: Schema.optionalKey(Resource.Labels),
  }),
  Schema.Struct({
    op: Schema.Literal("create_context"),
    id: NamedContext.ContextId,
    name: Resource.DisplayName,
    description: Schema.optionalKey(Resource.Description),
    clauses: Schema.Array(ClauseInput).check(Schema.isMinLength(1), Schema.isMaxLength(20)),
    personal: Schema.optionalKey(Schema.Boolean),
  }),
  Schema.Struct({
    op: Schema.Literal("update_context"),
    id: NamedContext.ContextId,
    name: Schema.optionalKey(Resource.DisplayName),
    description: Schema.optionalKey(Resource.Description),
    clauses: Schema.optionalKey(Schema.Array(ClauseInput).check(Schema.isMinLength(1), Schema.isMaxLength(20))),
  }),
  Schema.Struct({ op: Schema.Literal("delete_context"), id: NamedContext.ContextId }),
  Schema.Struct({
    op: Schema.Literals(["enable", "request", "disable"]),
    target: Schema.optionalKey(TargetInput),
    targets: Schema.optionalKey(Schema.Array(TargetInput).check(Schema.isMinLength(1), Schema.isMaxLength(200))),
    owner: Schema.optionalKey(Owner),
    team: Schema.optionalKey(Schema.String),
    context: Schema.optionalKey(Schema.NullOr(NamedContext.ContextId)),
    when: Schema.optionalKey(WhenInput),
    mode: Schema.optionalKey(Rule.CascadeMode),
    rule_id: Schema.optionalKey(Rule.RuleId),
    name: Schema.optionalKey(Resource.DisplayName),
    description: Schema.optionalKey(Resource.Description),
  }),
  Schema.Struct({
    op: Schema.Literal("create_rule"),
    name: Resource.DisplayName,
    description: Schema.optionalKey(Resource.Description),
    enabled: Schema.optionalKey(Schema.Boolean),
    priority: Schema.optionalKey(Rule.Priority),
    owner: Schema.optionalKey(Owner),
    team: Schema.optionalKey(Schema.String),
    context: Schema.optionalKey(Schema.NullOr(NamedContext.ContextId)),
    when: Schema.optionalKey(WhenInput),
    on: Schema.optionalKey(Schema.Array(TargetInput)),
    offer: Schema.optionalKey(Schema.Array(TargetInput)),
    off: Schema.optionalKey(Schema.Array(TargetInput)),
    mode: Schema.optionalKey(Rule.CascadeMode),
    tighten: Schema.optionalKey(Rule.Tightenings),
  }),
  Schema.Struct({
    op: Schema.Literal("update_client"),
    client: Schema.String.annotate({ description: '"this" or the name of one of your clients' }),
    name: Schema.optionalKey(Schema.String),
    signals: Schema.optionalKey(ContextSignal.ContextSignals),
  }),
  Schema.Struct({ op: Schema.Literal("delete_rule"), id: Rule.RuleId }),
  Schema.Struct({
    op: Schema.Literal("update_rule"),
    id: Rule.RuleId,
    name: Schema.optionalKey(Resource.DisplayName),
    description: Schema.optionalKey(Resource.Description),
    enabled: Schema.optionalKey(Schema.Boolean),
    priority: Schema.optionalKey(Rule.Priority),
    context: Schema.optionalKey(Schema.NullOr(NamedContext.ContextId)),
    when: Schema.optionalKey(WhenInput),
    on: Schema.optionalKey(Schema.Array(TargetInput)),
    offer: Schema.optionalKey(Schema.Array(TargetInput)),
    off: Schema.optionalKey(Schema.Array(TargetInput)),
    remove_targets: Schema.optionalKey(Schema.Array(TargetInput)),
    tighten: Schema.optionalKey(Rule.Tightenings),
  }),
  Schema.Struct({
    op: Schema.Literal("share"),
    id: Resource.ResourceId,
    with: Schema.Literals(["me", "team", "org"]),
    team: Schema.optionalKey(Schema.String),
    mode: Schema.optionalKey(Rule.CascadeMode),
  }),
  Schema.Struct({
    op: Schema.Literal("create_bundle"),
    id: Bundle.BundleId,
    name: Resource.DisplayName,
    description: Schema.optionalKey(Resource.Description),
    items: Schema.Array(TargetInput),
    personal: Schema.optionalKey(Schema.Boolean),
  }),
  Schema.Struct({
    op: Schema.Literal("update_bundle"),
    id: Bundle.BundleId,
    name: Schema.optionalKey(Resource.DisplayName),
    description: Schema.optionalKey(Resource.Description),
    items: Schema.optionalKey(Schema.Array(TargetInput)),
    add: Schema.optionalKey(Schema.Array(TargetInput)),
    remove: Schema.optionalKey(Schema.Array(TargetInput)),
  }),
  Schema.Struct({ op: Schema.Literal("delete_bundle"), id: Bundle.BundleId }),
  Schema.Struct({
    op: Schema.Literal("disconnect"),
    id: Resource.ResourceId,
    connection: Schema.optionalKey(Resource.ConnectionName),
  }),
]);
export type Change = typeof Change.Type;

export const ApplyParameters = Schema.Struct({
  changes: Schema.Array(Change).check(Schema.isMinLength(1), Schema.isMaxLength(100)),
  expected_revision: Schema.optionalKey(
    Schema.Int.annotate({
      description: "The revision hub_list or hub_get answered; the batch fails if it moved",
    }),
  ),
});

/** The changes agx hub's history cannot undo, which ask the user first. */
export const isDestructive = (change: Change): boolean =>
  change.op === "delete_resource" || change.op === "delete_bundle" || change.op === "disconnect";

export const describeTarget = (target: TargetInput): string =>
  target.resource !== undefined
    ? `resource ${target.resource}${target.connection === undefined ? "" : ` with connection ${target.connection}`}`
    : target.bundle !== undefined
      ? `bundle ${target.bundle}`
      : `label ${target.label ?? "?"}`;

export const describeChange = (change: Change): string => {
  switch (change.op) {
    case "enable":
    case "request":
    case "disable": {
      const targets = [...(change.target === undefined ? [] : [change.target]), ...(change.targets ?? [])];
      return `${change.op} ${targets.map(describeTarget).join(", ")} for ${change.owner ?? "me"}`;
    }
    case "create_rule":
      return `create rule "${change.name}"`;
    case "update_client":
      return `update client ${change.client}`;
    case "disconnect":
      return `disconnect ${change.id} (connection ${change.connection ?? Resource.defaultConnection})`;
    case "create_resource":
    case "update_resource":
    case "delete_resource":
    case "label":
    case "create_context":
    case "update_context":
    case "delete_context":
    case "delete_rule":
    case "update_rule":
    case "share":
    case "create_bundle":
    case "update_bundle":
    case "delete_bundle":
      return `${change.op.replaceAll("_", " ")} ${change.id}`;
  }
};

export const AddServerParameters = Schema.Struct({
  url: Resource.HttpUrl.annotate({ description: "The server's streamable HTTP URL, e.g. https://mcp.example.com/mcp" }),
  id: Schema.optionalKey(
    Resource.ResourceId.annotate({ description: "Its resource ID; made from its name if left out" }),
  ),
  name: Schema.optionalKey(Resource.DisplayName),
  description: Schema.optionalKey(Resource.Description),
  labels: Schema.optionalKey(Resource.Labels),
  enable: Schema.optionalKey(
    EnableAt.annotate({ description: "On for you everywhere (me, default), on this client only, or not yet (none)" }),
  ),
  organization: Schema.optionalKey(
    Schema.Boolean.annotate({ description: "Owners and admins: add it as the organization's instead of yours" }),
  ),
});

export const ConnectParameters = Schema.Struct({
  resource_id: Resource.ResourceId,
  connection: Schema.optionalKey(
    Resource.ConnectionName.annotate({
      description:
        "Which of your connections to the server: an existing name signs it in again, a new one adds a connection " +
        "(another account on the same server); default when left out",
    }),
  ),
  method: Schema.optionalKey(
    Schema.String.annotate({
      description: "An auth method key (hub_get kind connection lists them); default the first",
    }),
  ),
});

export const ImportParameters = Schema.Struct({
  repository_url: Skill.RepositoryUrl,
  subpath: Schema.optionalKey(Skill.Subpath),
  ref: Schema.optionalKey(Skill.Ref.annotate({ description: "Branch, semver range or commit; default main" })),
  policy: Schema.optionalKey(Skill.UpdatePolicy.annotate({ description: "branch (default), semver or pinned" })),
  id: Schema.optionalKey(Skill.SkillSourceId),
  name: Schema.optionalKey(Resource.DisplayName),
  credential_id: Schema.optionalKey(Schema.String),
  preview: Schema.optionalKey(Schema.Boolean.annotate({ description: "Only list what it would import" })),
});

export const FileEdit = Schema.Struct({
  path: Skill.FilePath,
  text: Schema.optionalKey(Schema.String),
  delete: Schema.optionalKey(Schema.Boolean),
});

export const EditSkillParameters = Schema.Struct({
  source_id: Skill.SkillSourceId,
  skill: Resource.SkillName,
  action: Schema.optionalKey(Schema.Literals(["create", "save", "delete"])),
  description: Schema.optionalKey(Skill.SkillDescription),
  files: Schema.optionalKey(Schema.Array(FileEdit)),
  message: Schema.optionalKey(Skill.VersionMessage),
  base_commit: Schema.optionalKey(Skill.CommitSha),
  source_name: Schema.optionalKey(Resource.DisplayName),
});

export const ExplainParameters = Schema.Struct({
  resource_id: Schema.optionalKey(Resource.ResourceId),
  signals: Schema.optionalKey(
    ContextSignal.ContextSignals.annotate({
      description: "Context signals to explain with instead of this connection's (the client's are always there)",
    }),
  ),
  path: Schema.optionalKey(Selection.Context.cases.Path.fields.path),
  git_remote: Schema.optionalKey(Selection.Context.cases.GitRemote.fields.gitRemote),
});

// Helpers

export const itemOf = (target: TargetInput): Effect.Effect<Bundle.Item, McpError.McpToolError> => {
  const given = [target.resource, target.bundle, target.label].filter((value) => value !== undefined);
  if (given.length !== 1) {
    return Effect.fail(McpError.toolError("hub_apply", "Name exactly one of resource, bundle and label in a target"));
  }
  if (target.connection !== undefined && target.resource === undefined) {
    return Effect.fail(McpError.toolError("hub_apply", "Only a resource target names a connection"));
  }
  if (target.resource !== undefined) {
    return Effect.succeed(
      Bundle.Item.cases.Resource.make(
        target.connection === undefined
          ? { resourceId: target.resource }
          : { resourceId: target.resource, connection: target.connection },
      ),
    );
  }
  if (target.bundle !== undefined) {
    return Effect.succeed(Bundle.Item.cases.Bundle.make({ bundleId: target.bundle }));
  }
  if (target.label === undefined) {
    return Effect.fail(McpError.toolError("hub_apply", "Name exactly one of resource, bundle and label in a target"));
  }
  return Effect.succeed(Bundle.Item.cases.Label.make({ label: target.label }));
};

export const sameItem = Rule.sameTarget;

export const valuesOf = (input: OneOrMore | undefined): ReadonlyArray<string> =>
  input === undefined ? [] : Predicate.isString(input) ? [input] : input;

export const ownerFor = (owner: Owner, team: string | undefined): Effect.Effect<Rule.Owner, McpError.McpToolError> => {
  switch (owner) {
    case "me":
      return Effect.succeed(Rule.Owner.cases.User.make({}));
    case "org":
      return Effect.succeed(Rule.Owner.cases.Org.make({}));
    case "team":
      return team === undefined
        ? Effect.fail(McpError.toolError("hub_apply", 'owner "team" needs team: an ID from hub_list kind team'))
        : Effect.succeed(Rule.Owner.cases.Team.make({ teamId: Team.TeamId.make(team) }));
  }
};

export const remotePattern = (remote: string) =>
  /[*?[{]/.test(remote) ? remote : SelectionEngine.normalizeGitRemote(remote);

export const concreteRemote = (remote: string) => Glob.escape(SelectionEngine.normalizeGitRemote(remote));

export const ownerLabel = (resource: { readonly ownerId: Session.UserId | null }, userId: Session.UserId): string =>
  resource.ownerId === null ? "organization" : resource.ownerId === userId ? "me" : `member ${resource.ownerId}`;

export const short = (text: string, length = 200): string =>
  text.length <= length ? text : `${text.slice(0, length)}…`;

export const targetJson = (item: Bundle.Item): Schema.JsonObject =>
  Bundle.Item.match(item, {
    Resource: ({ resourceId, connection }): Schema.JsonObject =>
      connection === undefined ? { resource: resourceId } : { resource: resourceId, connection },
    Bundle: ({ bundleId }): Schema.JsonObject => ({ bundle: bundleId }),
    Label: ({ label }): Schema.JsonObject => ({ label }),
  });

export const connectionSummary = (server: Credential.ServerConnections): Schema.JsonObject => ({
  resource_id: server.resourceId,
  name: server.name,
  url: server.url,
  connections: server.connections.map((connection): Schema.JsonObject => ({
    name: connection.name,
    status: connection.status,
    method: connection.method,
  })),
  methods: server.methods.map((method): Schema.JsonObject => ({
    key: method.key,
    kind: method.kind,
    label: method.label,
  })),
  shared_credential: server.shared,
  anonymous: server.anonymous,
});

export const statusOf = (
  server: Credential.ServerConnections,
  name: Resource.ConnectionName,
): Credential.ConnectionStatus =>
  server.connections.find((connection) => connection.name === name)?.status ?? "not_connected";

export const matchesQuery = (query: string | undefined, texts: ReadonlyArray<string>): boolean => {
  if (query === undefined) {
    return true;
  }
  const words = query
    .toLowerCase()
    .split(/\s+/)
    .filter((word) => word.length > 0);
  const haystack = texts.join(" ").toLowerCase();
  return words.every((word) => haystack.includes(word));
};

export const argumentsOf = <S extends Schema.Codec<unknown, unknown>>(schema: S) => {
  const json = toJson(schema);
  return (params: S["Type"]) =>
    json(params).pipe(Effect.filterOrElse(isJsonObject, () => Effect.die("Tool parameters encode to a JSON object")));
};

export const decodeSpec = (json: Readonly<Record<string, Schema.Json>>) =>
  decodeResourceSpec(renameKeys(camelKey)(json)).pipe(
    Effect.mapError((error) => McpError.toolError("hub_apply", `The spec does not fit its kind: ${error.message}`)),
  );

export const bundleItems = (items: ReadonlyArray<TargetInput>) => Effect.forEach(items, itemOf);
