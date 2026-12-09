import * as Schema from "effect/Schema";
import * as Bundle from "./Bundle.ts";
import * as ContextTag from "./ContextTag.ts";
import * as Client from "./Client.ts";
import * as Resource from "./Resource.ts";
import * as Rule from "./Rule.ts";
import * as Session from "./Session.ts";
import * as Team from "./Team.ts";

const GitRemote = Schema.Trimmed.check(Schema.isMinLength(1), Schema.isMaxLength(2000));

/**
 * What a session is working on: a path on its client (with the Git remote of the repository there, when known), a
 * Git remote alone, or nothing yet. Trusted as given; a launcher sends it in request headers, the agent changes it
 * with `hub_set_context`.
 */
export const Context = Schema.TaggedUnion({
  None: {},
  Path: {
    path: Schema.Trimmed.check(Schema.isMinLength(1), Schema.isMaxLength(4000)),
    gitRemote: Schema.optionalKey(GitRemote),
  },
  GitRemote: { gitRemote: GitRemote },
});
export type Context = typeof Context.Type;

/** The context of a path, a Git remote, both (the repository at the path) or neither. */
export const contextOf = (path: string | undefined, gitRemote: string | undefined): Context => {
  if (path === undefined) {
    return gitRemote === undefined ? Context.cases.None.make({}) : Context.cases.GitRemote.make({ gitRemote });
  }
  return gitRemote === undefined ? Context.cases.Path.make({ path }) : Context.cases.Path.make({ path, gitRemote });
};

/** The Git remote a context's remote conditions match: a remote alone, or the one of the repository at its path. */
export const gitRemoteOf = (context: Context): string | undefined =>
  Context.guards.None(context) ? undefined : context.gitRemote;

/**
 * Who the selection is resolved for: the signed-in user, or for owners and admins another member (`userId`), through
 * a client of that person's, in a context, with context tags beyond the client's (`tags`: a harness as
 * `harness:<name>`, a request's tags).
 */
export const ExplainRequest = Schema.Struct({
  userId: Schema.optional(Session.UserId),
  clientId: Schema.NullOr(Client.ClientId),
  context: Context,
  tags: Schema.optionalKey(ContextTag.ContextTags),
});
export type ExplainRequest = typeof ExplainRequest.Type;

/**
 * Turns targets on (`add`), on request (`request`) or off (`remove`) for an owner under conditions: the one way the
 * web app's switches, the management tools and access grants change what someone gets (`Configuration.setState`).
 * The targets leave the owner's lasting rules with these conditions that do otherwise, a rule left empty going, then
 * join the rule for the action, made if there is none. A rule with an expiry is one of its own: it leaves the lasting
 * ones as they are, so they hold again once it expires.
 */
export const SetState = Schema.Struct({
  owner: Rule.Owner,
  /** Absent means always. */
  when: Schema.optionalKey(Rule.Conditions),
  action: Rule.Action,
  targets: Rule.Targets,
  /** How an org or team addition reaches members; absent, `default`. Other rules are always `default`. */
  mode: Schema.optional(Rule.CascadeMode),
  /** Absent means for good. */
  expiresAt: Schema.optionalKey(Schema.NullOr(Schema.DateTimeUtcFromString)),
  /**
   * Where the change is made from, for the caller's own selection: a resource that ends up in the wanted state there
   * without a rule (a broader one does it) gets none. Without it, only turning off what these conditions themselves
   * turned on stops short of a rule.
   */
  at: Schema.optional(ExplainRequest.mapFields(({ userId: _userId, ...fields }) => fields)),
});
export type SetState = typeof SetState.Type;

/** What `SetState` did: the rule the targets joined (`null` when none was needed) and the rules they left. */
export const StateSet = Schema.Struct({
  rule: Schema.NullOr(Rule.RuleId),
  changed: Schema.Array(Rule.RuleId),
});
export type StateSet = typeof StateSet.Type;

/**
 * What one rule did to one resource:
 *
 * - `included`: added it;
 * - `enforced`: added it, and no deeper rule can remove it;
 * - `offered`: an `optional` addition, which leaves it off until a deeper rule adds it;
 * - `requestable`: put it on request: off, but the harness sees it and may ask the user for it;
 * - `removed`: removed it;
 * - `blocked`: tried to remove it or put it on request, but it is enforced.
 */
export const Outcome = Schema.Literals(["included", "enforced", "offered", "requestable", "removed", "blocked"]);
export type Outcome = typeof Outcome.Type;

export const Step = Schema.Struct({
  ruleId: Rule.RuleId,
  owner: Rule.Owner,
  /**
   * For each condition of the rule, the values that matched: the context tags that held each tag group, the path and
   * remote patterns that matched.
   */
  matched: Rule.Conditions,
  action: Rule.Action,
  mode: Rule.CascadeMode,
  /** The bundles the rule reached the resource through, outermost first; empty when it names the resource. */
  via: Schema.Array(Bundle.BundleId),
  /** The tag the rule (or a bundle on the way) reached the resource by, if it named one. */
  tag: Schema.NullOr(Resource.Tag),
  /**
   * The connection of an MCP server the step applied to: the one the rule named, else `default` for an addition and
   * each one turned on so far for a removal (one step each). `null` for other kinds.
   */
  connection: Schema.NullOr(Resource.ConnectionName),
  outcome: Outcome,
});
export type Step = typeof Step.Type;

/** A rule that tightened an MCP server's tool policy where it applied. */
export const Tightening = Schema.Struct({
  ruleId: Rule.RuleId,
  owner: Rule.Owner,
  matched: Rule.Conditions,
  policy: Rule.Tightening,
});
export type Tightening = typeof Tightening.Type;

/**
 * A resource with every step that touched it, in the order they applied. A selected MCP server lists the user's
 * connections it is used with (`connections`): the first is served under the server's ID, each other one under
 * `<server ID>-<connection>`. Empty for other kinds and for what is off.
 *
 * `requestable` lists the connections it is on request with (`default` for other kinds, when it is off), `granted`
 * the ones a grant of the connection's session turned on from on request (`default` for other kinds).
 *
 * An MCP server's `tightenings` are those of every rule that applies, in the order the rules apply; its calls get the
 * strictest of its own policy and these (`policiesOf`). Empty for other kinds.
 */
export const Entry = Schema.Struct({
  resource: Resource.Resource,
  connections: Schema.Array(Resource.ConnectionName),
  requestable: Schema.Array(Resource.ConnectionName),
  granted: Schema.Array(Resource.ConnectionName),
  steps: Schema.Array(Step),
  tightenings: Schema.Array(Tightening),
});
export type Entry = typeof Entry.Type;

/**
 * The policies a call to a tool of the entry's MCP server gets the strictest of (`Resource.toolPolicy`): the server's
 * own, then each applying rule's tightening. Empty for other kinds.
 */
export const policiesOf = (entry: Entry): ReadonlyArray<Resource.McpServerPolicy> =>
  Resource.ResourceSpec.guards.McpServer(entry.resource.spec)
    ? [entry.resource.spec.policy, ...entry.tightenings.map((tightening) => tightening.policy)]
    : [];

/**
 * Something the selection cannot serve as it stands:
 *
 * - `MissingResource`, `MissingBundle`, `BundleCycle`: a rule refers to something that cannot be resolved; the rest of
 *   the rule still applies;
 * - `SkillNameConflict`: two selected skill resources serve different skills under the same served name. Only one
 *   is served, `keptBy`: the one a more specific rule turned on, else the older one; this one is not served.
 */
export const Issue = Schema.TaggedUnion({
  MissingResource: { ruleId: Rule.RuleId, resourceId: Schema.String, via: Schema.Array(Bundle.BundleId) },
  MissingBundle: { ruleId: Rule.RuleId, bundleId: Schema.String, via: Schema.Array(Bundle.BundleId) },
  BundleCycle: { ruleId: Rule.RuleId, path: Schema.Array(Bundle.BundleId) },
  SkillNameConflict: {
    servedName: Schema.String,
    resourceId: Resource.ResourceId,
    keptBy: Resource.ResourceId,
  },
});
export type Issue = typeof Issue.Type;

export const TeamRef = Schema.Struct({ id: Team.TeamId, name: Schema.String });
export type TeamRef = typeof TeamRef.Type;

/** The resources a session gets for its context, with the provenance of each. */
export const Selection = Schema.Struct({
  client: Schema.NullOr(Client.ClientRef),
  context: Context,
  /** The context's tags (`ContextTag`): the client's, the harness's and the request's. */
  tags: Schema.Array(ContextTag.ContextTag),
  /** The user's teams, in the order their rules apply. */
  teams: Schema.Array(TeamRef),
  /** What is on, ordered by kind, then ID. */
  selected: Schema.Array(Entry),
  /** What is off but on request with some connection: the harness sees it and may ask for it. Same order. */
  requestable: Schema.Array(Entry),
  /** What some rule touched but is off: removed, or offered and never added. Same order. */
  excluded: Schema.Array(Entry),
  issues: Schema.Array(Issue),
});
export type Selection = typeof Selection.Type;
