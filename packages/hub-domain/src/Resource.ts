import * as Schema from "effect/Schema";
import * as Session from "./Session.ts";
import * as Team from "./Team.ts";

/** A stable, human-chosen identifier, unique per organization: lowercase letters, digits and dashes. */
export const Slug = Schema.String.check(
  Schema.isPattern(/^[a-z0-9][a-z0-9-]{0,62}$/, {
    message: "Use 1 to 63 lowercase letters, digits and dashes, starting with a letter or digit",
  }),
);

export const ResourceId = Slug.pipe(Schema.brand("ResourceId"));
export type ResourceId = typeof ResourceId.Type;

/**
 * The name of one of a user's connections to an MCP server, unique per user and server: `default`, `work`, `client-x`. A
 * user with two accounts on one server keeps a connection for each.
 */
export const ConnectionName = Schema.String.check(
  Schema.isPattern(/^[a-z0-9][a-z0-9-]{0,31}$/, {
    message: "Use 1 to 32 lowercase letters, digits and dashes, starting with a letter or digit",
  }),
);
export type ConnectionName = typeof ConnectionName.Type;
export const isConnectionName = Schema.is(ConnectionName);

/** The connection a server is used with when nothing names one, and the name a user's first connection gets. */
export const defaultConnection: ConnectionName = "default";

/**
 * A skill's name, as the Agent Skills specification has it: 1 to 64 lowercase letters and digits in words joined by
 * single hyphens. It is also the name of the skill's directory and the authority of its `skill://` URIs.
 */
export const SkillName = Schema.String.check(
  Schema.isPattern(/^[a-z0-9]+(?:-[a-z0-9]+)*$/, {
    message: "Use lowercase letters and digits in words joined by single hyphens",
  }),
  Schema.isMaxLength(64),
);
export type SkillName = typeof SkillName.Type;

/** A display name: trimmed, 1 to 200 characters. */
export const DisplayName = Schema.Trimmed.check(Schema.isMinLength(1), Schema.isMaxLength(200));

export const Description = Schema.String.check(Schema.isMaxLength(2000));

export const HttpUrl = Schema.Trimmed.check(
  Schema.isPattern(/^https?:\/\/[^\s/]+/, { message: "Use an http:// or https:// URL" }),
  Schema.isMaxLength(2000),
);

/**
 * Where an OAuth provider sends the browser back: `hub` is agx hub's own `/oauth/upstream/callback`; `loopback` is
 * `http://localhost:<loopbackPort>/callback`, for providers that only accept loopback redirects. The browser fails to
 * load that page, and the user pastes its URL into agx hub.
 */
export const OAuthRedirect = Schema.Literals(["hub", "loopback"]);
export type OAuthRedirect = typeof OAuthRedirect.Type;

/** How agx hub signs in to an upstream server with OAuth. */
export const OAuthSettings = Schema.Struct({
  /** A client registered with the provider by hand; `null` registers one dynamically (RFC 7591). */
  clientId: Schema.NullOr(Schema.Trimmed.check(Schema.isMinLength(1), Schema.isMaxLength(500))),
  /** Space-separated; empty asks for the scopes the server advertises, if any. */
  scopes: Schema.Trimmed.check(Schema.isMaxLength(2000)),
  redirect: OAuthRedirect,
  loopbackPort: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 65_535 })),
});
export type OAuthSettings = typeof OAuthSettings.Type;

/** What a personal connection to a server holds: a token, headers, or an OAuth grant. */
export const PersonalKind = Schema.Literals(["bearer", "headers", "oauth"]);
export type PersonalKind = typeof PersonalKind.Type;

/** Names one OAuth configuration among a server's methods, so a connection records which one it signed in with. */
export const MethodKey = Schema.String.check(
  Schema.isPattern(/^[a-z0-9][a-z0-9-]{0,62}$/, {
    message: "Use 1 to 63 lowercase letters, digits and dashes, starting with a letter or digit",
  }),
);

/**
 * One way agx hub may authenticate to an MCP server:
 *
 * - `None`: anonymously;
 * - `OAuth`: each user signs in with this configuration (`key` tells several apart, e.g. two providers);
 * - `Bearer`, `Headers`: each user enters a token or headers;
 * - `Shared`: a shared credential of the organization or a team, used for everyone it applies to.
 */
export const McpAuthMethod = Schema.TaggedUnion({
  None: {},
  OAuth: { key: MethodKey, label: DisplayName, settings: OAuthSettings },
  Bearer: {},
  Headers: {},
  Shared: { credentialId: Schema.String.check(Schema.isMinLength(1)) },
});
export type McpAuthMethod = typeof McpAuthMethod.Type;

/** The key a connection records for a method: `bearer`, `headers`, an OAuth method's own key; others have none. */
export const methodKey = (method: McpAuthMethod): string =>
  McpAuthMethod.match(method, {
    None: () => "none",
    OAuth: ({ key }) => key,
    Bearer: () => "bearer",
    Headers: () => "headers",
    Shared: ({ credentialId }) => `shared:${credentialId}`,
  });

/** A method a user connects with themselves, and what that connection holds. */
export interface PersonalMethod {
  readonly key: string;
  readonly kind: PersonalKind;
  readonly label: string;
  readonly oauth: OAuthSettings | null;
}

/** The methods of a server a user connects with themselves, in the order the server lists them. */
export const personalMethods = (auth: McpAuth): ReadonlyArray<PersonalMethod> =>
  auth.flatMap((method): ReadonlyArray<PersonalMethod> =>
    McpAuthMethod.match(method, {
      None: () => [],
      Shared: () => [],
      Bearer: (): ReadonlyArray<PersonalMethod> => [
        { key: "bearer", kind: "bearer", label: "Personal token", oauth: null },
      ],
      Headers: (): ReadonlyArray<PersonalMethod> => [
        { key: "headers", kind: "headers", label: "Personal headers", oauth: null },
      ],
      OAuth: ({ key, label, settings }): ReadonlyArray<PersonalMethod> => [
        { key, kind: "oauth", label, oauth: settings },
      ],
    }),
  );

/** The shared credentials a server may use, in its order. */
export const sharedCredentialIds = (auth: McpAuth): ReadonlyArray<string> =>
  auth.flatMap((method) => (McpAuthMethod.guards.Shared(method) ? [method.credentialId] : []));

/** Whether a server may be reached without any credential. */
export const allowsAnonymous = (auth: McpAuth): boolean => auth.some(McpAuthMethod.guards.None);

/**
 * How agx hub may authenticate to an MCP server: the methods it allows, at least one, each key once. A call uses the
 * user's personal connection (made with one of the personal methods) first, else the first shared credential that
 * applies to them, else no credential when `None` is allowed; otherwise the user must connect.
 */
export const McpAuth = Schema.Array(McpAuthMethod).check(
  Schema.isMinLength(1, { message: "Allow at least one way to authenticate" }),
  Schema.makeFilter((methods: ReadonlyArray<McpAuthMethod>) => {
    const keys = methods.map(methodKey);
    return new Set(keys).size === keys.length || "Each method may be listed once, and OAuth keys must differ";
  }),
);
export type McpAuth = typeof McpAuth.Type;

/** What agx hub does with a call to an upstream tool: forward it, ask the user first, or hide the tool. */
export const ToolPolicy = Schema.Literals(["allow", "ask", "block"]);
export type ToolPolicy = typeof ToolPolicy.Type;

/**
 * Standard MCP tool annotations (`Tool.annotations`) that agx hub inspects when evaluating annotation-aware tool
 * policies and displaying capability badges.
 */
export const ToolAnnotations = Schema.Struct({
  readOnlyHint: Schema.optionalKey(Schema.Boolean),
  destructiveHint: Schema.optionalKey(Schema.Boolean),
  idempotentHint: Schema.optionalKey(Schema.Boolean),
  openWorldHint: Schema.optionalKey(Schema.Boolean),
});
export type ToolAnnotations = typeof ToolAnnotations.Type;

/**
 * Policy overrides by MCP tool annotation class: `destructive` (`destructiveHint === true`) takes precedence over
 * `readOnly` (`readOnlyHint === true`), which takes precedence over `write` (`readOnlyHint === false`). Tools without
 * matching annotations fall through to `McpServerPolicy.default`.
 */
export const AnnotationPolicies = Schema.Struct({
  readOnly: Schema.optionalKey(ToolPolicy),
  write: Schema.optionalKey(ToolPolicy),
  destructive: Schema.optionalKey(ToolPolicy),
});
export type AnnotationPolicies = typeof AnnotationPolicies.Type;

/**
 * A server's policy: a default for its tools, optional overrides by MCP tool annotation class, and overrides by
 * upstream tool name or pattern (`ToolPattern`).
 */
export const McpServerPolicy = Schema.Struct({
  default: ToolPolicy,
  annotations: Schema.optionalKey(AnnotationPolicies),
  tools: Schema.Record(Schema.String, ToolPolicy),
});
export type McpServerPolicy = typeof McpServerPolicy.Type;

export const defaultPolicy: McpServerPolicy = { default: "allow", tools: {} };

/** Built-in one-click policy presets offered when configuring an MCP server. */
export const PolicyPreset = Schema.Literals(["allow_all", "safe", "read_only", "ask_all", "custom"]);
export type PolicyPreset = typeof PolicyPreset.Type;

/** The dynamic `McpServerPolicy` written by a built-in preset (keeping existing per-tool overrides if passed). */
export const policyForPreset = (
  preset: Exclude<PolicyPreset, "custom">,
  tools: Readonly<Record<string, ToolPolicy>> = {},
): McpServerPolicy => {
  switch (preset) {
    case "allow_all":
      return { default: "allow", tools: { ...tools } };
    case "safe":
      return {
        default: "ask",
        annotations: { readOnly: "allow", write: "ask", destructive: "ask" },
        tools: { ...tools },
      };
    case "read_only":
      return {
        default: "block",
        annotations: { readOnly: "allow" },
        tools: { ...tools },
      };
    case "ask_all":
      return { default: "ask", tools: { ...tools } };
  }
};

/** Whether a policy's default + annotation rules match one of the built-in presets (ignoring per-tool overrides). */
export const detectPolicyPreset = (policy: McpServerPolicy): PolicyPreset => {
  const ann = policy.annotations;
  const noAnn =
    ann === undefined || (ann.readOnly === undefined && ann.write === undefined && ann.destructive === undefined);
  if (noAnn) {
    if (policy.default === "allow") {
      return "allow_all";
    }
    if (policy.default === "ask") {
      return "ask_all";
    }
    return "custom";
  }
  if (
    policy.default === "ask" &&
    ann.readOnly === "allow" &&
    (ann.write === undefined || ann.write === "ask") &&
    (ann.destructive === undefined || ann.destructive === "ask")
  ) {
    return "safe";
  }
  if (
    policy.default === "block" &&
    ann.readOnly === "allow" &&
    (ann.write === undefined || ann.write === "block") &&
    (ann.destructive === undefined || ann.destructive === "block")
  ) {
    return "read_only";
  }
  return "custom";
};

/**
 * A tool name, or a pattern over a server's tool names in which `*` matches any run of characters: `delete_*`,
 * `*_write`, `*`. `*` is the only wildcard, so `?`, `[`, `]`, `{` and `}` are refused rather than taken literally.
 */
export const ToolPattern = Schema.Trimmed.check(
  Schema.isMinLength(1),
  Schema.isMaxLength(200),
  Schema.isPattern(/^[^\s?[\]{}]+$/, {
    message: "Use a tool name, or a pattern in which * matches any characters, without spaces, ?, [ ], { }",
  }),
);
export type ToolPattern = typeof ToolPattern.Type;
export const isToolPattern = Schema.is(ToolPattern);

/** Whether a tool pattern has a wildcard, rather than naming one tool. */
export const isWildcard = (pattern: string): boolean => pattern.includes("*");

/**
 * Whether `pattern` (`ToolPattern`) matches the tool name `tool`. Hand-rolled: `effect/Glob` is a path glob, where
 * `*` stops at `/` and `?`, `[…]` and `{…}` are wildcards too.
 */
export const toolPatternMatches = (pattern: string, tool: string): boolean => {
  const parts = pattern.split("*");
  const first = parts[0] ?? "";
  const last = parts.at(-1) ?? "";
  if (parts.length === 1) {
    return pattern === tool;
  }
  if (tool.length < first.length + last.length || !tool.startsWith(first) || !tool.endsWith(last)) {
    return false;
  }
  const end = tool.length - last.length;
  let at = first.length;
  for (const middle of parts.slice(1, -1)) {
    const found = tool.indexOf(middle, at);
    if (found === -1 || found + middle.length > end) {
      return false;
    }
    at = found + middle.length;
  }
  return true;
};

const strictness: Record<ToolPolicy, number> = { allow: 0, ask: 1, block: 2 };

/** The stricter of two policies: `block` over `ask` over `allow`. */
export const stricter = (a: ToolPolicy, b: ToolPolicy): ToolPolicy => (strictness[b] > strictness[a] ? b : a);

/** The policy an annotation rule gives a tool, if its annotations match one configured on `policy`. */
export const annotationPolicyOf = (
  annotations: AnnotationPolicies | undefined,
  toolAnnotations: ToolAnnotations | undefined,
): ToolPolicy | undefined => {
  if (annotations === undefined || toolAnnotations === undefined) {
    return undefined;
  }
  if (toolAnnotations.destructiveHint === true && annotations.destructive !== undefined) {
    return annotations.destructive;
  }
  if (toolAnnotations.readOnlyHint === true && annotations.readOnly !== undefined) {
    return annotations.readOnly;
  }
  if (toolAnnotations.readOnlyHint === false && annotations.write !== undefined) {
    return annotations.write;
  }
  return undefined;
};

/**
 * The policy one policy gives an upstream tool: the entry of its name; else of the matching pattern with the most
 * literal characters (`delete_repo_*` over `delete_*` over `*`), the stricter of patterns as long; else the matching
 * annotation rule (`destructive` > `readOnly` > `write`); else the default.
 */
export const policyOf = (policy: McpServerPolicy, tool: string, toolAnnotations?: ToolAnnotations): ToolPolicy => {
  const own = Object.hasOwn(policy.tools, tool) ? policy.tools[tool] : undefined;
  if (own !== undefined) {
    return own;
  }
  let best: { readonly literal: number; readonly value: ToolPolicy } | undefined;
  for (const [pattern, value] of Object.entries(policy.tools)) {
    if (!isWildcard(pattern) || !toolPatternMatches(pattern, tool)) {
      continue;
    }
    const literal = pattern.replaceAll("*", "").length;
    if (
      best === undefined ||
      literal > best.literal ||
      (literal === best.literal && stricter(best.value, value) === value)
    ) {
      best = { literal, value };
    }
  }
  return best?.value ?? annotationPolicyOf(policy.annotations, toolAnnotations) ?? policy.default;
};

/**
 * The policy a call to an upstream tool gets under several policies at once, a server's own and the tightenings of
 * the rules that apply: the strictest any of them gives the tool (`policyOf`).
 */
export const toolPolicy = (
  policies: ReadonlyArray<McpServerPolicy>,
  tool: string,
  toolAnnotations?: ToolAnnotations,
): ToolPolicy =>
  policies.reduce<ToolPolicy>((current, policy) => stricter(current, policyOf(policy, tool, toolAnnotations)), "allow");

export const PromptArgument = Schema.Struct({
  name: Schema.Trimmed.check(Schema.isMinLength(1), Schema.isMaxLength(100)),
  description: Description,
  required: Schema.Boolean,
});
export type PromptArgument = typeof PromptArgument.Type;

/** How long agx hub waits for an upstream tool call when a server sets no timeout of its own. */
export const defaultCallTimeoutSeconds = 120;

/** A server's call timeout: 1 second to 1 hour. */
export const CallTimeoutSeconds = Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 3600 }));

/** Where instructions go among the others a harness gets: lower first. */
export const InstructionsOrder = Schema.Int.check(Schema.isBetween({ minimum: -1_000_000, maximum: 1_000_000 }));

export const defaultInstructionsOrder = 500;

/** The name a skill resource's skill is served under: its served name, else the skill's own; `null` when unlinked. */
export const servedNameOf = (spec: {
  readonly skillName: string | null;
  readonly servedName: string | null;
}): string | null => spec.servedName ?? spec.skillName;

const isResourceId = Schema.is(ResourceId);

/** `value` cut to `length` characters, without a trailing dash. */
const cut = (value: string, length: number): string => value.slice(0, length).replace(/-+$/, "");

/**
 * A slug (`Slug`) made from a name: lowercase letters, digits and dashes, cut to 63 characters. Empty when the name has
 * none of those.
 */
export const slugify = (name: string): string =>
  cut(
    name
      .normalize("NFKD")
      .replaceAll(/\p{Diacritic}/gu, "")
      .toLowerCase()
      .replaceAll(/[^a-z0-9]+/g, "-")
      .replaceAll(/^-+|-+$/g, ""),
    63,
  );

/** `base`, or `base-2`, `base-3`… when slugs in `taken` already have it. */
export const uniqueSlug = (base: string, taken: ReadonlySet<string>): string => {
  if (base === "" || !taken.has(base)) {
    return base;
  }
  for (let suffix = 2; ; suffix++) {
    const tail = `-${suffix}`;
    const candidate = `${cut(base, 63 - tail.length)}${tail}`;
    if (!taken.has(candidate)) {
      return candidate;
    }
  }
};

/**
 * The ID a new skill resource for `sourceId`'s skill `skillName` gets: the skill's name, or `<sourceId>-<name>` when
 * that is taken (or is no valid ID), then the same with a counter; each cut to an ID's 63 characters.
 */
export const skillResourceId = (sourceId: string, skillName: string, taken: ReadonlySet<string>): ResourceId => {
  if (isResourceId(skillName) && !taken.has(skillName)) {
    return skillName;
  }
  const base = `${sourceId}-${skillName}`;
  for (let attempt = 1; ; attempt += 1) {
    const suffix = attempt === 1 ? "" : `-${attempt}`;
    const candidate = `${cut(base, 63 - suffix.length)}${suffix}`;
    if (isResourceId(candidate) && !taken.has(candidate)) {
      return candidate;
    }
  }
};

/** What a resource is, with the fields of its kind. */
export const ResourceSpec = Schema.TaggedUnion({
  McpServer: {
    url: HttpUrl,
    auth: McpAuth,
    policy: McpServerPolicy,
    /**
     * How long one tool call may take before agx hub cancels it upstream and answers a timeout error; absent means
     * `defaultCallTimeoutSeconds`. Progress the server reports does not extend it.
     */
    callTimeoutSeconds: Schema.optionalKey(CallTimeoutSeconds),
  },
  /**
   * One skill of a skill source, by its name; the source's locked commit decides which version is served. Both are
   * `null` for a skill not linked to a source yet, which serves nothing. Harnesses get the skill under `servedName`;
   * `null` serves it under its own name (`servedNameOf`).
   */
  Skill: {
    sourceId: Schema.NullOr(Slug),
    skillName: Schema.NullOr(Schema.String),
    servedName: Schema.NullOr(SkillName),
  },
  /**
   * Markdown the harness gets as server instructions, joined with the other selected instructions by `order`, then
   * ID. Not for secrets: those belong in credentials.
   */
  Instructions: {
    content: Schema.String.check(Schema.isMaxLength(200_000)),
    order: InstructionsOrder,
  },
  Prompt: {
    arguments: Schema.Array(PromptArgument),
    template: Schema.String.check(Schema.isMaxLength(200_000)),
  },
  /**
   * The switch of agent memory (`Memory`): where it is on, sessions read and write their person's memories. An
   * organization has at most one, and it holds nothing itself.
   */
  Memory: {},
});
export type ResourceSpec = typeof ResourceSpec.Type;
export type McpServerSpec = typeof ResourceSpec.cases.McpServer.Type;
export type SkillSpec = typeof ResourceSpec.cases.Skill.Type;

/** The spec of an MCP server; other kinds have none. */
export const mcpServerSpecOf = (spec: ResourceSpec): McpServerSpec | undefined =>
  ResourceSpec.match(spec, {
    McpServer: (server) => server,
    Skill: () => undefined,
    Instructions: () => undefined,
    Prompt: () => undefined,
    Memory: () => undefined,
  });

/** The spec of a skill resource; other kinds have none. */
export const skillSpecOf = (spec: ResourceSpec): SkillSpec | undefined =>
  ResourceSpec.match(spec, {
    McpServer: () => undefined,
    Skill: (skill) => skill,
    Instructions: () => undefined,
    Prompt: () => undefined,
    Memory: () => undefined,
  });

/** The tool policy a resource's own spec sets: an MCP server's; other kinds call no tools and have the default. */
export const toolPolicyOf = (spec: ResourceSpec): McpServerPolicy =>
  ResourceSpec.match(spec, {
    McpServer: (server) => server.policy,
    Skill: () => defaultPolicy,
    Instructions: () => defaultPolicy,
    Prompt: () => defaultPolicy,
    Memory: () => defaultPolicy,
  });

/** Where instructions go among the others they are joined with; other kinds sort as the default. */
export const instructionsOrderOf = (spec: ResourceSpec): number =>
  ResourceSpec.match(spec, {
    McpServer: () => defaultInstructionsOrder,
    Skill: () => defaultInstructionsOrder,
    Instructions: (instructions) => instructions.order,
    Prompt: () => defaultInstructionsOrder,
    Memory: () => defaultInstructionsOrder,
  });

/** The Markdown instructions give harnesses; other kinds give none. */
export const instructionsContentOf = (spec: ResourceSpec): string =>
  ResourceSpec.match(spec, {
    McpServer: () => "",
    Skill: () => "",
    Instructions: (instructions) => instructions.content,
    Prompt: () => "",
    Memory: () => "",
  });

/**
 * A label on resources that lists filter by and rules select by: lowercase letters, digits and `:/._-`, e.g. `work`
 * or `repo:acme/skills`. A rule naming a label reaches every resource with it, including ones labeled later.
 */
export const Label = Schema.Trimmed.check(
  Schema.isPattern(/^[a-z0-9][a-z0-9:/._-]{0,99}$/, {
    message: "Use up to 100 lowercase letters, digits and : / . _ -, starting with a letter or digit",
  }),
);
export type Label = typeof Label.Type;
export const isLabel = Schema.is(Label);

export const Labels = Schema.Array(Label).check(Schema.isMaxLength(50, { message: "Use at most 50 labels" }));

/** A label from typed text: lowercased, spaces as dashes, other characters dropped. */
export const labelOf = (typed: string): string =>
  typed
    .trim()
    .toLowerCase()
    .replaceAll(/\s+/g, "-")
    .replaceAll(/[^a-z0-9:/._-]/g, "")
    .replace(/^[^a-z0-9]+/, "")
    .slice(0, 100);

/** What agx hub knows of a skill resource's source, for its automatic label. */
export interface SourceRef {
  readonly id: string;
  readonly repositoryUrl: string | null;
}

/** `owner/repo` of a repository URL (`https://github.com/owner/repo.git`, `git@host:owner/repo`). */
const repositoryPath = (url: string): string =>
  url
    .trim()
    .replace(/^[a-z][a-z0-9+.-]*:\/\/[^/]+\//i, "")
    .replace(/^[^@/]+@[^:/]+:/, "")
    .replace(/\.git$/, "")
    .replace(/\/+$/, "")
    .toLowerCase();

/**
 * The labels agx hub gives a resource itself, which nobody removes by hand: an MCP server's `host:<domain>`, an
 * imported skill's `repo:<owner>/<repo>`, and a local skill's `source:<id>`.
 */
export const autoLabels = (spec: ResourceSpec, source: SourceRef | null): ReadonlyArray<Label> => {
  const own = ResourceSpec.match(spec, {
    McpServer: ({ url }) => {
      const host = /^https?:\/\/(?:[^@/]*@)?([^/:?#]+)/i.exec(url)?.[1];
      return host === undefined ? [] : [`host:${host.toLowerCase()}`];
    },
    Skill: () =>
      source === null
        ? []
        : source.repositoryUrl === null
          ? [`source:${source.id}`]
          : [labelOf(`repo:${repositoryPath(source.repositoryUrl)}`)],
    Instructions: () => [],
    Prompt: () => [],
    Memory: () => [],
  });
  return own.filter(isLabel);
};

/**
 * What a resource is, as a value (stored, filtered by, reported): lowercase like every enum agx hub keeps. The
 * `ResourceSpec` variant of each is its `_tag`, a type name (`kindOf`).
 */
export const ResourceKind = Schema.Literals(["mcp_server", "skill", "instructions", "prompt", "memory"]);
export type ResourceKind = typeof ResourceKind.Type;

const kinds: Readonly<Record<ResourceSpec["_tag"], ResourceKind>> = {
  McpServer: "mcp_server",
  Skill: "skill",
  Instructions: "instructions",
  Prompt: "prompt",
  Memory: "memory",
};

/** The kind of a resource with this spec. */
export const kindOf = (spec: { readonly _tag: ResourceSpec["_tag"] }): ResourceKind => kinds[spec._tag];

/**
 * An MCP server, skill, instructions or prompt defined in an organization. `ownerId` is set on a personal resource:
 * one member added it for themselves, and only they get it until an owner or admin shares it with a team or the
 * organization. A `draft` is a personal resource still being set up (an MCP server between its steps): nobody gets it.
 */
export const Resource = Schema.Struct({
  id: ResourceId,
  name: Schema.String,
  description: Schema.String,
  spec: ResourceSpec,
  ownerId: Schema.NullOr(Session.UserId),
  draft: Schema.Boolean,
  /** The labels people gave it. */
  labels: Schema.Array(Label),
  /** The labels agx hub gives it (`autoLabels`). */
  autoLabels: Schema.Array(Label),
  createdAt: Schema.DateTimeUtcFromString,
  updatedAt: Schema.DateTimeUtcFromString,
});
export type Resource = typeof Resource.Type;

/** A short note on why an instruction version was saved, optional on create, update and rollback. */
export const VersionMessage = Schema.Trimmed.check(
  Schema.isMaxLength(200, { message: "Keep the note under 200 characters" }),
);

/** Who saved an instruction version; the name is kept at save time in case the user changes or leaves. */
export const InstructionAuthor = Schema.Struct({
  id: Schema.String,
  name: Schema.String,
});
export type InstructionAuthor = typeof InstructionAuthor.Type;

/** A 1-based revision number of an instructions resource. */
export const InstructionVersionNumber = Schema.Int.check(
  Schema.isGreaterThanOrEqualTo(1, { message: "Version must be at least 1" }),
);

/** One saved version of an instructions resource. */
export const InstructionVersion = Schema.Struct({
  version: InstructionVersionNumber,
  name: Schema.String,
  description: Schema.String,
  content: Schema.String,
  order: InstructionsOrder,
  author: Schema.NullOr(InstructionAuthor),
  message: Schema.NullOr(Schema.String),
  createdAt: Schema.DateTimeUtcFromString,
  /** Whether this is the version currently served. */
  current: Schema.Boolean,
});
export type InstructionVersion = typeof InstructionVersion.Type;

/** Every saved version of an instructions resource, newest first. */
export const InstructionHistory = Schema.Struct({
  resourceId: ResourceId,
  entries: Schema.Array(InstructionVersion),
});
export type InstructionHistory = typeof InstructionHistory.Type;

/** Roll an instructions resource back to an earlier version (saving a new version equal to it). */
export const RollbackInstruction = Schema.Struct({
  version: InstructionVersionNumber,
  message: Schema.optionalKey(VersionMessage),
});
export type RollbackInstruction = typeof RollbackInstruction.Type;

export const CreateResource = Schema.Struct({
  id: ResourceId,
  name: DisplayName,
  description: Description,
  spec: ResourceSpec,
  labels: Schema.optionalKey(Labels),
  /** Optional change note recorded for instructions resources. */
  message: Schema.optionalKey(VersionMessage),
  /** A resource for the creator only; members only create these. Absent means the organization's. */
  personal: Schema.optionalKey(Schema.Boolean),
  /** A personal resource still being set up; `share` finishes it. */
  draft: Schema.optionalKey(Schema.Boolean),
});
export type CreateResource = typeof CreateResource.Type;

/** Everything but the ID, which is stable; the kind cannot change either. */
export const UpdateResource = Schema.Struct({
  name: DisplayName,
  description: Description,
  spec: ResourceSpec,
  /** Absent keeps the labels it has. */
  labels: Schema.optionalKey(Labels),
  /** Optional change note recorded when updating an instructions resource. */
  message: Schema.optionalKey(VersionMessage),
});
export type UpdateResource = typeof UpdateResource.Type;

export class ResourceNotFound extends Schema.TaggedError<ResourceNotFound>()(
  "ResourceNotFound",
  { resourceId: Schema.String },
  { httpApiStatus: 404 },
) {}

export class InstructionVersionNotFound extends Schema.TaggedError<InstructionVersionNotFound>()(
  "InstructionVersionNotFound",
  { resourceId: Schema.String, version: Schema.Int },
  { httpApiStatus: 404 },
) {}

/** The organization has its memory resource already. */
export class MemoryResourceExists extends Schema.TaggedError<MemoryResourceExists>()(
  "MemoryResourceExists",
  { resourceId: Schema.String },
  { httpApiStatus: 409 },
) {
  override get message(): string {
    return `The organization has a memory resource already: ${this.resourceId}`;
  }
}

export class ResourceIdTaken extends Schema.TaggedError<ResourceIdTaken>()(
  "ResourceIdTaken",
  { resourceId: Schema.String },
  { httpApiStatus: 409 },
) {}

/** An update tried to turn a resource into another kind. */
export class ResourceKindChanged extends Schema.TaggedError<ResourceKindChanged>()(
  "ResourceKindChanged",
  { resourceId: Schema.String, kind: ResourceKind },
  { httpApiStatus: 400 },
) {}

/** The cascade modes a team or organization assignment may have (`Rule.CascadeMode`, which imports this module). */
const ShareMode = Schema.Literals(["enforce", "default", "optional"]);

/**
 * Who gets a resource, decided when it is finished or shared: only its owner (`Me`, a personal resource), a team, or
 * everyone in the organization. Sharing with a team or the organization makes the resource the organization's (owners
 * and admins only) and assigns it with the cascade mode.
 */
export const ShareResource = Schema.TaggedUnion({
  Me: {
    /** Optional named context ID where the resource is turned on for its owner. */
    contextId: Schema.optionalKey(Schema.NullOr(Slug)),
    /**
     * Where it is on for its owner: inline conditions (`Rule.Conditions`, which imports this module, so the server
     * checks them); left out with no `contextId`, everywhere.
     */
    when: Schema.optionalKey(
      Schema.Struct({
        signals: Schema.optionalKey(Schema.Array(Schema.String)),
        path: Schema.optionalKey(Schema.Array(Schema.String)),
        gitRemote: Schema.optionalKey(Schema.Array(Schema.String)),
      }),
    ),
  },
  Team: { teamId: Team.TeamId, mode: ShareMode },
  Org: { mode: ShareMode },
});
export type ShareResource = typeof ShareResource.Type;

/** Every label of a resource: the ones people gave it and agx hub's own. */
export const allLabels = (resource: Resource): ReadonlyArray<Label> => [
  ...new Set([...resource.autoLabels, ...resource.labels]),
];
