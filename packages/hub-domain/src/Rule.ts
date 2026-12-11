import * as DateTime from "effect/DateTime";
import * as Schema from "effect/Schema";
import type * as Types from "effect/Types";
import * as Bundle from "./Bundle.ts";
import * as NamedContext from "./NamedContext.ts";
import * as Resource from "./Resource.ts";
import * as Session from "./Session.ts";
import * as Team from "./Team.ts";

export const RuleId = Schema.String.pipe(Schema.brand("RuleId"));
export type RuleId = typeof RuleId.Type;

/**
 * Whom a rule belongs to, which is also its tier: org rules apply first, then team rules, then the user's own (`User`,
 * "me"), so a person's own rules override what their teams and the organization give them.
 */
export const Owner = Schema.TaggedUnion({
  Org: {},
  Team: { teamId: Team.TeamId },
  User: {},
});
export type Owner = typeof Owner.Type;

/** Whose a rule is, as a value (stored, reported): lowercase like every enum agx hub keeps (`ownerKindOf`). */
export const OwnerKind = Schema.Literals(["org", "team", "user"]);
export type OwnerKind = typeof OwnerKind.Type;

const ownerKinds: Readonly<Record<Owner["_tag"], OwnerKind>> = { Org: "org", Team: "team", User: "user" };

/** The kind of an owner. */
export const ownerKindOf = (owner: { readonly _tag: Owner["_tag"] }): OwnerKind => ownerKinds[owner._tag];

/** The team whose rule it is; the organization's and a person's own rules have none. */
export const teamOf = (owner: Owner): Team.TeamId | undefined =>
  Owner.match(owner, { Org: () => undefined, Team: ({ teamId }) => teamId, User: () => undefined });

/**
 * When a rule applies (inline conditions, or refinement on top of a named context): every condition given must hold.
 * Empty means everywhere (or only the referenced named context's clauses).
 */
export const Conditions = NamedContext.MatchClause;
export type Conditions = NamedContext.MatchClause;

export const conditionKinds = NamedContext.clauseKinds;
export type ConditionKind = NamedContext.ClauseKind;

export const conditionsOf = NamedContext.clauseOf;
export const sameConditions = NamedContext.sameClause;
export const conditionCount = NamedContext.conditionCount;

/**
 * How an addition of an org or team rule reaches members:
 *
 * - `enforce`: always on; no later rule can remove it;
 * - `default`: on; a later rule may remove it;
 * - `optional`: off; offered, and on once a later rule adds it.
 *
 * A user's own rules, and removals, are always `default`.
 */
export const CascadeMode = Schema.Literals(["enforce", "default", "optional"]);
export type CascadeMode = typeof CascadeMode.Type;

/**
 * What a rule does to a target: turns it on (`add`), off (`remove`), or offers it on request (`request`): the harness
 * sees that it exists and what it is for, but gets none of its tools or content until the user grants it
 * (`hub_request_access`). A rule holds a list of targets for each (`TargetLists`).
 */
export const Action = Schema.Literals(["add", "request", "remove"]);
export type Action = typeof Action.Type;

/**
 * How a rule was created:
 *
 * - `manual`: curated named rule with human intent; quick toggles never overwrite its name or description;
 * - `quick`: per-context quick-toggle bucket managed by switches / `setState`;
 * - `grant`: created from approving an access request (`hub_request_access`), storing the request's reason.
 */
export const RuleKind = Schema.Literals(["manual", "quick", "grant"]);
export type RuleKind = typeof RuleKind.Type;

/** Explicit priority within an owner tier: higher strictly dominates lower. Default is `0`. */
export const Priority = Schema.Int.check(Schema.isBetween({ minimum: -1000, maximum: 1000 }));
export type Priority = typeof Priority.Type;

/** A rule's lists of targets, by what it does to them, in the order a rule applies them. */
export const lists = ["on", "offer", "off"] as const;
export type List = (typeof lists)[number];

/** The action a rule takes on the targets of each list. */
export const actionOf: Readonly<Record<List, Action>> = { on: "add", offer: "request", off: "remove" };

/** The list of a rule holding the targets it takes an action on. */
export const listOf: Readonly<Record<Action, List>> = { add: "on", request: "offer", remove: "off" };

/**
 * What a tightening key names: one MCP server (`github`), every MCP server carrying a resource label (`label:work`),
 * or every selected MCP server (`*`).
 */
export const TighteningKey = Schema.String.check(
  Schema.isPattern(/^(?:\*|label:[a-z0-9][a-z0-9:/._-]{0,99}|[a-z0-9][a-z0-9-]{0,62})$/, {
    message: "Use an MCP server ID, label:<label>, or *",
  }),
);
export type TighteningKey = typeof TighteningKey.Type;

export const isAllTighteningKey = (key: string): boolean => key === "*";

export const labelOfTighteningKey = (key: string): Resource.Label | undefined =>
  key.startsWith("label:") ? key.slice("label:".length) : undefined;

/**
 * A stricter tool policy for MCP servers: a floor (`default`), optional annotation overrides (`readOnly`, `write`,
 * `destructive`), and policies by tool name or pattern (`Resource.ToolPattern`). A tightening never loosens the
 * server's own policy: calls get the strictest of the server's policy and every applying tightening.
 */
export const Tightening = Schema.Struct({
  default: Resource.ToolPolicy,
  annotations: Schema.optionalKey(Resource.AnnotationPolicies),
  tools: Schema.Record(Resource.ToolPattern, Resource.ToolPolicy).check(Schema.isMaxProperties(500)),
});
export type Tightening = typeof Tightening.Type;

/**
 * Stricter tool policies a rule applies to matching MCP servers (`<serverId>`, `label:<label>`, or `*`). Tightenings
 * apply if and only if a server is selected or requestable — a policy-only rule never turns a server on.
 */
export const Tightenings = Schema.Record(TighteningKey, Tightening);
export type Tightenings = typeof Tightenings.Type;

/** Targets of one list of a rule: resources, bundles and labels, each once, in the order they were added. */
export const TargetList = Schema.Array(Bundle.Item).check(Schema.isMaxLength(500));

/** Targets of one action, at least one: what `Selection.SetState` changes. */
export const Targets = Schema.Array(Bundle.Item).check(Schema.isMinLength(1), Schema.isMaxLength(500));

/**
 * What a rule does, list by list: the targets it turns on (`on`), offers on request (`offer`) and turns off (`off`).
 * A target is in one list at most. A rule applies its lists in this order, so a resource two of them reach through
 * bundles or labels ends as the later says: `on` a bundle, `off` one resource in it.
 */
export const TargetLists = Schema.Struct({ on: TargetList, offer: TargetList, off: TargetList });
export type TargetLists = typeof TargetLists.Type;

/**
 * A named rule: turns targets on, offers them on request, turns them off, and/or tightens MCP tool policies for an
 * owner when its named context and/or inline conditions match.
 */
export const Rule = Schema.Struct({
  id: RuleId,
  name: Schema.String,
  description: Schema.String,
  enabled: Schema.Boolean,
  priority: Priority,
  kind: RuleKind,
  owner: Owner,
  contextId: Schema.NullOr(NamedContext.ContextId),
  when: Conditions,
  ...TargetLists.fields,
  /** How what it turns on reaches members (org and team rules); `default` for everything else. */
  mode: CascadeMode,
  tighten: Tightenings,
  /** When the rule stops applying (a temporary grant); `null` for good. */
  expiresAt: Schema.NullOr(Schema.DateTimeUtcFromString),
  /** The person a user rule belongs to; `null` for org and team rules. */
  userId: Schema.NullOr(Session.UserId),
  createdAt: Schema.DateTimeUtcFromString,
});
export type Rule = typeof Rule.Type;

const listInput = Schema.optionalKey(TargetList);

/**
 * A rule to create: always creates a distinct named rule (no scope-bucket auto-merging). Must carry at least one
 * target (`on`/`offer`/`off`) or at least one policy tightening (`tighten`).
 */
export const CreateRule = Schema.Struct({
  name: Resource.DisplayName,
  description: Schema.optionalKey(Resource.Description),
  enabled: Schema.optionalKey(Schema.Boolean),
  priority: Schema.optionalKey(Priority),
  kind: Schema.optionalKey(RuleKind),
  owner: Owner,
  contextId: Schema.optionalKey(Schema.NullOr(NamedContext.ContextId)),
  /** Absent means no inline refinement (matches everywhere when `contextId` is also absent). */
  when: Schema.optionalKey(Conditions),
  on: listInput,
  offer: listInput,
  off: listInput,
  /** How what it turns on reaches members: only org and team rules take another than `default`. */
  mode: CascadeMode,
  tighten: Schema.optionalKey(Tightenings),
  /** Absent means for good. */
  expiresAt: Schema.optionalKey(Schema.NullOr(Schema.DateTimeUtcFromString)),
  /** The member a user rule is for (owners and admins); absent means the caller. */
  userId: Schema.optional(Session.UserId),
});
export type CreateRule = typeof CreateRule.Type;

/** Replaces a rule's definition while preserving its ID and creation order. */
export const UpdateRule = CreateRule;
export type UpdateRule = CreateRule;

/**
 * A patch to one rule: metadata (`name`, `description`, `enabled`, `priority`), context/conditions, target list
 * additions/removals, and tightenings. A rule left without targets and without tightenings is deleted.
 */
export const EditRule = Schema.Struct({
  name: Schema.optionalKey(Resource.DisplayName),
  description: Schema.optionalKey(Resource.Description),
  enabled: Schema.optionalKey(Schema.Boolean),
  priority: Schema.optionalKey(Priority),
  contextId: Schema.optionalKey(Schema.NullOr(NamedContext.ContextId)),
  when: Schema.optionalKey(Conditions),
  tighten: Schema.optionalKey(Tightenings),
  on: listInput,
  offer: listInput,
  off: listInput,
  removeTargets: Schema.optionalKey(TargetList),
});
export type EditRule = typeof EditRule.Type;

/** The rule after an edit; `null` when it lost its last target and tightening and was deleted. */
export const EditedRule = Schema.NullOr(Rule);
export type EditedRule = typeof EditedRule.Type;

/** A rule's lists of targets from lists that may be absent (empty). */
export const listsOf = (given: { readonly [L in List]?: ReadonlyArray<Bundle.Item> | undefined }): TargetLists => ({
  on: given.on ?? [],
  offer: given.offer ?? [],
  off: given.off ?? [],
});

/** A rule's targets with the list each is in, list by list in the order the rule applies them. */
export const targetsOf = (rule: TargetLists): ReadonlyArray<{ readonly list: List; readonly target: Bundle.Item }> =>
  lists.flatMap((list) => rule[list].map((target) => ({ list, target })));

/** How many targets a rule has in all its lists. */
export const targetCount = (rule: TargetLists): number => lists.reduce((sum, list) => sum + rule[list].length, 0);

/** The first target in more than one list of a rule, which a rule refuses; `undefined` when each is in one. */
export const repeatedTarget = (rule: TargetLists): Bundle.Item | undefined => {
  const all = targetsOf(rule);
  return all.find(({ list, target }, index) =>
    all.some((other, at) => at > index && other.list !== list && sameTarget(other.target, target)),
  )?.target;
};

/** Whether two targets are the same: the same resource with the same connection, bundle or label. */
export const sameTarget = (a: Bundle.Item, b: Bundle.Item): boolean =>
  Bundle.Item.match(a, {
    Resource: ({ resourceId, connection }) =>
      Bundle.Item.guards.Resource(b) && b.resourceId === resourceId && b.connection === connection,
    Bundle: ({ bundleId }) => Bundle.Item.guards.Bundle(b) && b.bundleId === bundleId,
    Label: ({ label }) => Bundle.Item.guards.Label(b) && b.label === label,
  });

/** Whether two owners are the same: the same tier, and for teams the same team. */
export const sameOwner = (a: Owner, b: Owner): boolean =>
  a._tag === b._tag && (!Owner.guards.Team(a) || (Owner.guards.Team(b) && a.teamId === b.teamId));

/** Whether a rule no longer applies at `now`. */
export const isExpired = (rule: { readonly expiresAt: DateTime.Utc | null }, now: DateTime.Utc): boolean =>
  rule.expiresAt !== null && DateTime.isLessThanOrEqualTo(rule.expiresAt, now);

/** Whether an annotation policy block has any non-redundant entries relative to `floor`. */
const cleanAnnotations = (
  annotations: Resource.AnnotationPolicies | undefined,
  floor: Resource.ToolPolicy,
): Resource.AnnotationPolicies | undefined => {
  if (annotations === undefined) {
    return undefined;
  }
  const next: Types.Mutable<Resource.AnnotationPolicies> = {};
  if (annotations.readOnly !== undefined && annotations.readOnly !== floor) {
    next.readOnly = annotations.readOnly;
  }
  if (annotations.write !== undefined && annotations.write !== floor) {
    next.write = annotations.write;
  }
  if (
    annotations.destructive !== undefined &&
    (annotations.destructive !== floor || next.readOnly !== undefined || next.write !== undefined)
  ) {
    next.destructive = annotations.destructive;
  }
  return next.readOnly === undefined && next.write === undefined && next.destructive === undefined ? undefined : next;
};

/**
 * A tightening with redundant entries removed while keeping exceptions to its own stricter `default`, annotation
 * rules, or wildcard patterns (e.g. `default: "block"` with `annotations: { readOnly: "allow" }` or `delete_*: "block"`
 * with `delete_draft: "allow"`).
 */
export const normalizeTightening = (policy: Tightening): Tightening => {
  const annotations = cleanAnnotations(policy.annotations, policy.default);
  const hasStricterFallback =
    policy.default !== "allow" ||
    annotations?.readOnly !== undefined ||
    annotations?.write !== undefined ||
    annotations?.destructive !== undefined ||
    Object.entries(policy.tools).some(
      ([tool, value]) => Resource.isWildcard(tool) && Resource.stricter(policy.default, value) !== policy.default,
    );
  const tools = Object.fromEntries(
    Object.entries(policy.tools).filter(([, value]) => (hasStricterFallback ? true : value !== "allow")),
  );
  return annotations === undefined
    ? { default: policy.default, tools }
    : { default: policy.default, annotations, tools };
};

/** Whether a tightening tightens nothing at all. */
export const isNoTightening = (policy: Tightening): boolean => {
  if (policy.default !== "allow") {
    return false;
  }
  const ann = policy.annotations;
  if (
    ann !== undefined &&
    ((ann.readOnly !== undefined && ann.readOnly !== "allow") ||
      (ann.write !== undefined && ann.write !== "allow") ||
      (ann.destructive !== undefined && ann.destructive !== "allow"))
  ) {
    return false;
  }
  return Object.values(policy.tools).every((value) => value === "allow");
};

export class RuleNotFound extends Schema.TaggedError<RuleNotFound>()(
  "RuleNotFound",
  { ruleId: Schema.String },
  { httpApiStatus: 404 },
) {}
