import * as DateTime from "effect/DateTime";
import * as Schema from "effect/Schema";
import * as Bundle from "./Bundle.ts";
import * as ContextTag from "./ContextTag.ts";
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

const Pattern = Schema.Trimmed.check(Schema.isMinLength(1), Schema.isMaxLength(1000));

const values = <S extends Schema.Top>(value: S) =>
  Schema.optionalKey(Schema.Array(value).check(Schema.isMinLength(1), Schema.isMaxLength(50)));

/**
 * When a rule applies: every condition given must hold. No condition means always.
 *
 * - `tags`: context tags (`ContextTag`), grouped by key, the part before the first `:`: `harness:codex` and
 *   `harness:opencode` form the `harness` group, `work` and `server` the group of tags without a key. Each group holds
 *   when the context has any of its tags; every group must hold. So `[harness:codex, harness:opencode, work]` is
 *   "from codex or opencode, on a client tagged work";
 * - `path`: a `/`-separated glob (`*`, `?`, `**`, `{a,b}`, `[…]`) matched against the context's path and each of its
 *   ancestors, so `/work/acme/*` also covers `/work/acme/api/src`; any of them may match;
 * - `gitRemote`: a glob over the normalized remote `host/owner/repo` (`git@github.com:org/repo.git` becomes
 *   `github.com/org/repo`), such as `github.com/org/*`; any of them may match.
 */
export const Conditions = Schema.Struct({
  tags: values(ContextTag.ContextTag),
  path: values(Pattern),
  gitRemote: values(Pattern),
});
export type Conditions = typeof Conditions.Type;

export const conditionKinds = ["tags", "path", "gitRemote"] as const;
export type ConditionKind = (typeof conditionKinds)[number];

/**
 * Conditions from lists of values: each list without repeats and sorted, empty ones left out. Two rules apply in the
 * same places exactly when their conditions made this way are equal.
 */
export const conditionsOf = (lists: {
  readonly [K in ConditionKind]?: ReadonlyArray<string> | undefined;
}): Conditions => {
  const when: { -readonly [K in ConditionKind]?: ReadonlyArray<string> } = {};
  for (const kind of conditionKinds) {
    const unique = [...new Set(lists[kind] ?? [])].toSorted();
    if (unique.length > 0) {
      when[kind] = unique;
    }
  }
  return when;
};

/** Whether two rules apply in the same places: the same values for each condition, in any order. */
export const sameConditions = (a: Conditions, b: Conditions): boolean =>
  conditionKinds.every((kind) => {
    const left = new Set(a[kind] ?? []);
    const right = new Set(b[kind] ?? []);
    return left.size === right.size && [...left].every((value) => right.has(value));
  });

/** How many conditions a rule has, each tag group one: more is more specific. */
export const conditionCount = (when: Conditions): number =>
  ContextTag.groups(when.tags ?? []).length +
  (when.path === undefined ? 0 : 1) +
  (when.gitRemote === undefined ? 0 : 1);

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

/** A rule's lists of targets, by what it does to them, in the order a rule applies them. */
export const lists = ["on", "offer", "off"] as const;
export type List = (typeof lists)[number];

/** The action a rule takes on the targets of each list. */
export const actionOf: Readonly<Record<List, Action>> = { on: "add", offer: "request", off: "remove" };

/** The list of a rule holding the targets it takes an action on. */
export const listOf: Readonly<Record<Action, List>> = { add: "on", request: "offer", remove: "off" };

/**
 * A stricter tool policy for one MCP server: a floor for its tools (`default`) and policies by tool name or by
 * pattern (`Resource.ToolPattern`: `delete_*`, `*_write`, `*`). A tool's own name wins over patterns, then the
 * pattern with the most literal characters, then, between patterns as long, the stricter policy (`Resource.policyOf`).
 */
export const Tightening = Schema.Struct({
  default: Resource.ToolPolicy,
  tools: Schema.Record(Resource.ToolPattern, Resource.ToolPolicy).check(Schema.isMaxProperties(500)),
});
export type Tightening = typeof Tightening.Type;

/**
 * Stricter tool policies a rule sets for MCP servers among the targets it turns on or offers, by resource ID. A
 * tightening never loosens: a call gets the strictest of the server's own policy and the tightenings of every rule
 * that applies (`Resource.toolPolicy`), so `allow` in one means "nothing tightened".
 */
export const Tightenings = Schema.Record(Resource.ResourceId, Tightening);
export type Tightenings = typeof Tightenings.Type;

/** Targets of one list of a rule: resources, bundles and tags, each once, in the order they were added. */
export const TargetList = Schema.Array(Bundle.Item).check(Schema.isMaxLength(500));

/** Targets of one action, at least one: what `Selection.SetState` changes. */
export const Targets = Schema.Array(Bundle.Item).check(Schema.isMinLength(1), Schema.isMaxLength(500));

/**
 * What a rule does, list by list: the targets it turns on (`on`), offers on request (`offer`) and turns off (`off`).
 * A target is in one list at most, and a rule has at least one. A rule applies its lists in this order, so a resource
 * two of them reach through bundles or tags ends as the later says: `on` a bundle, `off` one resource in it.
 */
export const TargetLists = Schema.Struct({ on: TargetList, offer: TargetList, off: TargetList });
export type TargetLists = typeof TargetLists.Type;

/**
 * Turns resources, bundles and tags (its targets) on, offers them on request or turns them off for an owner when its
 * conditions hold. Owner, conditions, mode and expiry are what a rule is; an owner has one rule for each, so its
 * targets come in one batch, each in the list of what the rule does to it.
 */
export const Rule = Schema.Struct({
  id: RuleId,
  owner: Owner,
  when: Conditions,
  ...TargetLists.fields,
  /** How what it turns on reaches members (org and team rules); `default` for everything else. */
  mode: CascadeMode,
  tighten: Tightenings,
  /**
   * When the rule stops applying (a grant for some hours); `null` for good. An expired rule is left out of selections
   * and listings, and the cleanup worker deletes it. Part of what a rule is, beside owner, conditions and mode, so a
   * time-limited grant never makes a lasting batch expire with it.
   */
  expiresAt: Schema.NullOr(Schema.DateTimeUtcFromString),
  /** The person a user rule belongs to; `null` for org and team rules. */
  userId: Schema.NullOr(Session.UserId),
  createdAt: Schema.DateTimeUtcFromString,
});
export type Rule = typeof Rule.Type;

const listInput = Schema.optionalKey(TargetList);

/**
 * A rule to add: its lists of targets (an absent one empty), at least one target in all, each in one list. When the
 * owner already has a rule with the same conditions, mode and expiry, the targets join it, each into its list here
 * (leaving another list of it), and that rule is answered: rules stay one per owner, conditions, mode and expiry.
 */
export const CreateRule = Schema.Struct({
  owner: Owner,
  /** Absent means always. */
  when: Schema.optionalKey(Conditions),
  on: listInput,
  offer: listInput,
  off: listInput,
  /** How what it turns on reaches members: only org and team rules take another than `default`. */
  mode: CascadeMode,
  /** Absent means none. Joining an existing rule, these replace its tightenings of the same servers. */
  tighten: Schema.optionalKey(Tightenings),
  /** Absent means for good. */
  expiresAt: Schema.optionalKey(Schema.NullOr(Schema.DateTimeUtcFromString)),
  /**
   * The member a user rule is for: owners and admins assign resources or bundles to one person. Absent, the rule is
   * the caller's.
   */
  userId: Schema.optional(Session.UserId),
});
export type CreateRule = typeof CreateRule.Type;

/**
 * A rule as changed: owner, conditions, target lists and mode replaced, its ID and age kept. Whoever may delete the
 * rule and create the new one may change it; `userId` moves a user rule to another member (owners and admins). A
 * change that would make it equal another rule of the owner (same conditions, mode and expiry) is refused.
 */
export const UpdateRule = CreateRule;
export type UpdateRule = CreateRule;

/**
 * A change to one rule's batch: conditions replaced when given; targets put in a list (`on`, `offer`, `off`; one in
 * another list of the rule moves) and taken out of whichever list has them (`removeTargets`, equal ones). A rule left
 * without targets is deleted; a server it no longer turns on or offers takes its tightening with it.
 */
export const EditRule = Schema.Struct({
  when: Schema.optionalKey(Conditions),
  /** Replaces the tightenings of the servers named; one that tightens nothing (`allow`, no tools) drops it. */
  tighten: Schema.optionalKey(Tightenings),
  on: listInput,
  offer: listInput,
  off: listInput,
  removeTargets: Schema.optionalKey(TargetList),
});
export type EditRule = typeof EditRule.Type;

/** The rule after an edit; `null` when it lost its last target and was deleted. */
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

/** Whether two targets are the same: the same resource with the same connection, bundle or tag. */
export const sameTarget = (a: Bundle.Item, b: Bundle.Item): boolean =>
  Bundle.Item.match(a, {
    Resource: ({ resourceId, connection }) =>
      Bundle.Item.guards.Resource(b) && b.resourceId === resourceId && b.connection === connection,
    Bundle: ({ bundleId }) => Bundle.Item.guards.Bundle(b) && b.bundleId === bundleId,
    Tag: ({ tag }) => Bundle.Item.guards.Tag(b) && b.tag === tag,
  });

/** Whether two owners are the same: the same tier, and for teams the same team. */
export const sameOwner = (a: Owner, b: Owner): boolean =>
  a._tag === b._tag && (!Owner.guards.Team(a) || (Owner.guards.Team(b) && a.teamId === b.teamId));

/** Whether a rule no longer applies at `now`. */
export const isExpired = (rule: { readonly expiresAt: DateTime.Utc | null }, now: DateTime.Utc): boolean =>
  rule.expiresAt !== null && DateTime.isLessThanOrEqualTo(rule.expiresAt, now);

/**
 * A tightening without what tightens nothing: entries looser than its floor, and entries as strict as the floor
 * unless a stricter pattern would otherwise decide their tools (`delete_*: block` beside `delete_draft: allow`).
 */
export const normalizeTightening = (policy: Tightening): Tightening => {
  const shadowed = Object.entries(policy.tools).some(
    ([tool, value]) => Resource.isWildcard(tool) && Resource.stricter(policy.default, value) !== policy.default,
  );
  return {
    default: policy.default,
    tools: Object.fromEntries(
      Object.entries(policy.tools).filter(([, value]) =>
        value === policy.default ? shadowed : Resource.stricter(policy.default, value) === value,
      ),
    ),
  };
};

/** Whether a tightening tightens nothing. */
export const isNoTightening = (policy: Tightening): boolean =>
  policy.default === "allow" && Object.values(policy.tools).every((value) => value === "allow");

export class RuleNotFound extends Schema.TaggedError<RuleNotFound>()(
  "RuleNotFound",
  { ruleId: Schema.String },
  { httpApiStatus: 404 },
) {}
