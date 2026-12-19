/**
 * Resolves a selection: which resources a user gets on a client in a context, and why. Pure, so it is tested
 * exhaustively without a database; `Configuration` loads its input.
 *
 * Semantics (Config Model v2 — Variant A strict domination DAG):
 *
 * - A rule applies when it is `enabled`, unexpired, belongs to an active owner tier (`org`, one of the user's teams,
 *   or `user`), its referenced `NamedContext` (if any) has at least one matching clause (OR across clauses, AND
 *   within a clause), and its inline `when` conditions all hold.
 * - Owner tiers apply strictly in order: `org`, then the user's teams (by name, then ID), then `user`.
 * - Within a single owner tier (and per team), rule B strictly dominates rule A iff:
 *   1. `B.priority > A.priority`, OR (`B.priority === A.priority` and):
 *   2. `B.conditionCount > A.conditionCount`, OR (`B.conditionCount === A.conditionCount` and):
 *   3. B and A matched the same condition dimensions (same signal key groups and path/remote presence) and B's
 *      matched path/remote pattern is strictly deeper than A's.
 * - Orthogonal or same-scope rules within a tier (neither dominates the other, e.g. `Work · BB` vs `Codex`, or two
 *   `Global` rules) both belong to the tier's maximal set for a `(resource, connection)` and resolve in action phase
 *   order: `on` -> `offer` -> `off` (`off` beats `offer` beats `on`, matching intra-rule list order).
 * - `enforce` (on org/team `on` targets) makes a `(resource, connection)` immune to all later `off`/`offer` steps.
 * - Tool policy tightenings apply monotonically (`block > ask > allow`) across every applying rule whose tightening
 *   key matches the server (`<serverId>`, `label:<label>`, or `*`), without turning the server on.
 */
import type * as Bundle from "@agx-hub/domain/Bundle";
import type * as Client from "@agx-hub/domain/Client";
import * as ContextSignal from "@agx-hub/domain/ContextSignal";
import type * as NamedContext from "@agx-hub/domain/NamedContext";
import * as Resource from "@agx-hub/domain/Resource";
import * as Rule from "@agx-hub/domain/Rule";
import * as Selection from "@agx-hub/domain/Selection";
import * as DateTime from "effect/DateTime";
import * as Glob from "effect/Glob";
import * as Match from "effect/Match";
import * as Order from "effect/Order";
import * as Record from "effect/Record";
import * as SkillNames from "./SkillNames.ts";

/** A rule as stored: `seq` is its creation order. */
export interface StoredRule extends Rule.Rule {
  readonly seq: number;
}

export interface BundleDefinition {
  readonly id: Bundle.BundleId;
  readonly items: ReadonlyArray<Bundle.Item>;
}

export interface Input {
  readonly resources: ReadonlyArray<Resource.Resource>;
  readonly bundles: ReadonlyArray<BundleDefinition>;
  /** Named contexts visible to the user (org contexts + the user's personal contexts). */
  readonly contexts?: ReadonlyArray<NamedContext.NamedContext> | undefined;
  /** The organization's org and team rules, and the user's own rules. */
  readonly rules: ReadonlyArray<StoredRule>;
  /** The user's teams; rules of other teams do not apply. */
  readonly teams: ReadonlyArray<Selection.TeamRef>;
  readonly client: Client.ClientRef | null;
  readonly context: Selection.Context;
  /** The context's signals: the client's, the harness's and the request's (see `contextSignals`). */
  readonly signals: ReadonlyArray<ContextSignal.ContextSignal>;
  /** What rules and grants expire against; without it none expires. */
  readonly now?: DateTime.Utc | undefined;
  /** The grants of the connection's session: resources it turned on from on request. */
  readonly grants?: ReadonlyArray<Grant> | undefined;
}

/** A resource (an MCP server with one connection) a session was granted from on request, until `expiresAt`. */
export interface Grant {
  readonly resourceId: Resource.ResourceId;
  readonly connection: Resource.ConnectionName;
  readonly expiresAt: DateTime.Utc | null;
}

/** The signals of a context, each once, sorted: what its client and harness give it, and the signals given besides. */
export const contextSignals = (
  client: { readonly slug: string; readonly signals: ReadonlyArray<string> } | null,
  harness: string | null,
  ...given: ReadonlyArray<ReadonlyArray<string>>
): ReadonlyArray<ContextSignal.ContextSignal> =>
  ContextSignal.union(
    client === null ? [] : ContextSignal.ofClient(client),
    harness === null ? [] : [ContextSignal.harness(harness)],
    ...given,
  );

const kindOrder: Record<Resource.ResourceKind, number> = {
  mcp_server: 0,
  skill: 1,
  instructions: 2,
  prompt: 3,
  system_prompt: 4,
};
/**
 * Whether a rule may offer the resource on request. A system prompt edit may not: agx launchers apply it before the
 * harness starts, so granting it mid-session could change nothing.
 */
export const offerable = (spec: Resource.ResourceSpec): boolean => !Resource.ResourceSpec.guards.SystemPrompt(spec);

const tierOrder: Record<Rule.OwnerKind, number> = { org: 0, team: 1, user: 2 };
const actionPhase: Record<Rule.Action, number> = { add: 0, request: 1, remove: 2 };

/** `/a/b/c`, `/a/b`, `/a` and `/`: a path matcher covers a directory and everything inside it. */
const pathAndAncestors = (path: string): ReadonlyArray<string> => {
  const segments = path.split("/").filter((segment) => segment.length > 0);
  const absolute = path.startsWith("/");
  const candidates: Array<string> = [];
  for (let length = segments.length; length > 0; length--) {
    const joined = segments.slice(0, length).join("/");
    candidates.push(absolute ? `/${joined}` : joined);
  }
  if (absolute) {
    candidates.push("/");
  }
  return candidates;
};

/**
 * A Git remote as `host/owner/repo`: without scheme, user, port, `.git` suffix or trailing slash, host lowercased.
 */
export const normalizeGitRemote = (remote: string): string => {
  let rest = remote.trim();
  const scheme = /^[a-z][a-z0-9+.-]*:\/\//i.exec(rest);
  if (scheme === null) {
    const scp = /^(?:[^@/]+@)?([^:/]+):(?!\/)(.*)$/.exec(rest);
    if (scp !== null) {
      rest = `${scp[1] ?? ""}/${scp[2] ?? ""}`;
    }
  } else {
    rest = rest.slice(scheme[0].length);
  }
  const slash = rest.indexOf("/");
  const authority = slash === -1 ? rest : rest.slice(0, slash);
  const path = slash === -1 ? "" : rest.slice(slash);
  const host = authority
    .replace(/^[^@]*@/, "")
    .replace(/:\d*$/, "")
    .toLowerCase();
  const cleaned = path
    .replace(/\/+$/, "")
    .replace(/\.git$/, "")
    .replace(/\/+$/, "");
  return `${host}${cleaned}`;
};

const segmentCount = (pattern: string): number => pattern.split("/").filter((segment) => segment.length > 0).length;

const globMatches = (pattern: string, candidates: ReadonlyArray<string>): boolean => {
  const glob = Glob.make(pattern, { dot: true });
  return candidates.some((candidate) => Glob.match(glob, candidate));
};

/** Where a connection is, as conditions see it. */
export interface Where {
  readonly context: Selection.Context;
  readonly signals: ReadonlyArray<string>;
}

/**
 * The values of each of the clause's conditions that match where the connection is (for `signals`, the context's
 * signals that hold each group); `undefined` unless every condition, and every signal group, has one.
 */
export const matchConditions = (when: Rule.Conditions, where: Where): Rule.Conditions | undefined => {
  const { context } = where;
  const signals = new Set(where.signals);
  const matched: { -readonly [K in Rule.ConditionKind]?: ReadonlyArray<string> } = {};
  if (when.signals !== undefined && when.signals.length > 0) {
    const hits: Array<string> = [];
    for (const group of ContextSignal.groups(when.signals)) {
      const held = group.signals.filter((signal) => signals.has(signal));
      if (held.length === 0) {
        return undefined;
      }
      hits.push(...held);
    }
    matched.signals = hits;
  }
  const path = Selection.Context.guards.Path(context) ? pathAndAncestors(context.path) : null;
  if (when.path !== undefined && when.path.length > 0) {
    const hits = path === null ? [] : when.path.filter((glob) => globMatches(glob, path));
    if (hits.length === 0) {
      return undefined;
    }
    matched.path = hits;
  }
  const gitRemote = Selection.gitRemoteOf(context);
  const remote = gitRemote === undefined ? null : normalizeGitRemote(gitRemote);
  if (when.gitRemote !== undefined && when.gitRemote.length > 0) {
    const hits =
      remote === null ? [] : when.gitRemote.filter((pattern) => globMatches(normalizeGitRemote(pattern), [remote]));
    if (hits.length === 0) {
      return undefined;
    }
    matched.gitRemote = hits;
  }
  return matched;
};

/** Combines two matched condition objects (e.g. a named context clause match and an inline refinement match). */
const mergeMatched = (a: Rule.Conditions, b: Rule.Conditions): Rule.Conditions =>
  Rule.conditionsOf({
    signals: [...(a.signals ?? []), ...(b.signals ?? [])],
    path: [...(a.path ?? []), ...(b.path ?? [])],
    gitRemote: [...(a.gitRemote ?? []), ...(b.gitRemote ?? [])],
  });

const pathDepthOf = (matched: Rule.Conditions): number => Math.max(0, ...(matched.path ?? []).map(segmentCount));

const remoteDepthOf = (matched: Rule.Conditions): number =>
  Math.max(0, ...(matched.gitRemote ?? []).map((pattern) => segmentCount(normalizeGitRemote(pattern))));

/** Specificity attributes of one matched rule, used for the strict domination DAG within an owner tier. */
interface MatchSpec {
  readonly priority: number;
  readonly conditionCount: number;
  readonly signalKeys: ReadonlyArray<string>;
  readonly hasPath: boolean;
  readonly pathDepth: number;
  readonly hasRemote: boolean;
  readonly remoteDepth: number;
}

const specOf = (rule: StoredRule, matched: Rule.Conditions): MatchSpec => ({
  priority: rule.priority,
  conditionCount: Rule.conditionCount(matched),
  signalKeys: [...new Set((matched.signals ?? []).map(ContextSignal.keyOf))].toSorted(),
  hasPath: (matched.path?.length ?? 0) > 0,
  pathDepth: pathDepthOf(matched),
  hasRemote: (matched.gitRemote?.length ?? 0) > 0,
  remoteDepth: remoteDepthOf(matched),
});

const sameStrings = (a: ReadonlyArray<string>, b: ReadonlyArray<string>): boolean =>
  a.length === b.length && a.every((value, index) => value === b[index]);

/**
 * Whether matched rule `b` strictly dominates matched rule `a` within the same owner tier:
 * 1. higher explicit `priority`;
 * 2. more matched conditions;
 * 3. same matched condition dimensions (identical signal key groups and path/remote presence) with strictly deeper
 *    path and/or Git remote pattern.
 *
 * Orthogonal contexts (e.g. `path` vs `harness:` signal) do NOT dominate one another.
 */
const dominates = (b: MatchSpec, a: MatchSpec): boolean => {
  if (b.priority !== a.priority) {
    return b.priority > a.priority;
  }
  if (b.conditionCount !== a.conditionCount) {
    return b.conditionCount > a.conditionCount;
  }
  if (!sameStrings(b.signalKeys, a.signalKeys) || b.hasPath !== a.hasPath || b.hasRemote !== a.hasRemote) {
    return false;
  }
  if (b.hasPath && b.hasRemote) {
    return (
      b.pathDepth >= a.pathDepth &&
      b.remoteDepth >= a.remoteDepth &&
      (b.pathDepth > a.pathDepth || b.remoteDepth > a.remoteDepth)
    );
  }
  if (b.hasPath) {
    return b.pathDepth > a.pathDepth;
  }
  if (b.hasRemote) {
    return b.remoteDepth > a.remoteDepth;
  }
  return false;
};

interface Placed {
  readonly rule: StoredRule;
  readonly contextName: string | null;
  readonly matched: Rule.Conditions;
  readonly tier: number;
  readonly teamPosition: number;
  readonly spec: MatchSpec;
  /** Topological sort key (weakest -> strongest): if B dominates A, B always sorts after A. */
  readonly topoKey: readonly [number, number, number, number, number, number, number];
}

const byTopoKey: Order.Order<Placed> = Order.mapInput(
  Order.Tuple([Order.Number, Order.Number, Order.Number, Order.Number, Order.Number, Order.Number, Order.Number]),
  (placed) => placed.topoKey,
);

const byClauseStrength: Order.Order<Rule.Conditions> = Order.combineAll([
  Order.mapInput(Order.Number, Rule.conditionCount),
  Order.mapInput(Order.Number, pathDepthOf),
  Order.mapInput(Order.Number, remoteDepthOf),
]);

/** Evaluates a rule's named context (OR over clauses) combined with its inline `when` conditions. */
const matchRule = (
  rule: StoredRule,
  contextsById: ReadonlyMap<string, NamedContext.NamedContext>,
  where: Where,
  issues: Array<Selection.Issue>,
): { readonly matched: Rule.Conditions; readonly contextName: string | null } | undefined => {
  const inline = matchConditions(rule.when, where);
  if (inline === undefined) {
    return undefined;
  }
  if (rule.contextId === null) {
    return { matched: inline, contextName: null };
  }
  const named = contextsById.get(rule.contextId);
  if (named === undefined) {
    issues.push(Selection.Issue.cases.MissingContext.make({ ruleId: rule.id, contextId: rule.contextId }));
    return undefined;
  }
  let best: Rule.Conditions | undefined;
  for (const clause of named.clauses) {
    const hit = matchConditions(clause, where);
    if (hit === undefined) {
      continue;
    }
    const combined = mergeMatched(hit, inline);
    if (best === undefined || byClauseStrength(combined, best) > 0) {
      best = combined;
    }
  }
  return best === undefined ? undefined : { matched: best, contextName: named.name };
};

/** The rules that apply to the input, placed in topological order (weakest -> strongest). */
const placeRules = (
  input: Input,
  contextsById: ReadonlyMap<string, NamedContext.NamedContext>,
  issues: Array<Selection.Issue>,
): ReadonlyArray<Placed> => {
  const teamOrder = new Map(input.teams.map((team, index) => [team.id, index] as const));
  const placed: Array<Placed> = [];
  for (const rule of input.rules) {
    if (!rule.enabled) {
      continue;
    }
    if (input.now !== undefined && Rule.isExpired(rule, input.now)) {
      continue;
    }
    const teamPosition = Rule.Owner.match(rule.owner, {
      Org: () => 0,
      Team: ({ teamId }) => teamOrder.get(teamId),
      User: () => 0,
    });
    if (teamPosition === undefined) {
      continue;
    }
    const result = matchRule(rule, contextsById, input, issues);
    if (result === undefined) {
      continue;
    }
    const tier = tierOrder[Rule.ownerKindOf(rule.owner)];
    const spec = specOf(rule, result.matched);
    placed.push({
      rule,
      contextName: result.contextName,
      matched: result.matched,
      tier,
      teamPosition,
      spec,
      topoKey: [tier, teamPosition, spec.priority, spec.conditionCount, spec.pathDepth, spec.remoteDepth, rule.seq],
    });
  }
  placed.sort(byTopoKey);
  return placed;
};

interface Reached {
  readonly resourceId: Resource.ResourceId;
  /** The connection the resource item named; `null` when it named none or the resource was reached by a label. */
  readonly connection: Resource.ConnectionName | null;
  readonly via: ReadonlyArray<Bundle.BundleId>;
  readonly label: Resource.Label | null;
}

interface Expansion {
  readonly reached: ReadonlyArray<Reached>;
  readonly issues: ReadonlyArray<Selection.Issue>;
}

/**
 * The resources an item reaches, each once, through the first path found depth-first; with the missing resources and
 * bundles and the cycles met on the way.
 */
export const expand = (
  ruleId: Rule.RuleId,
  item: Bundle.Item,
  resources: ReadonlySet<string>,
  bundles: ReadonlyMap<string, BundleDefinition>,
  labeled: ReadonlyMap<string, ReadonlyArray<Resource.ResourceId>> = new Map(),
): Expansion => {
  const reached: Array<Reached> = [];
  const seen = new Set<string>();
  const issues: Array<Selection.Issue> = [];

  const reach = (
    resourceId: Resource.ResourceId,
    connection: Resource.ConnectionName | null,
    via: ReadonlyArray<Bundle.BundleId>,
    label: Resource.Label | null,
  ) => {
    const key = `${resourceId} ${connection ?? ""}`;
    if (!seen.has(key)) {
      seen.add(key);
      reached.push({ resourceId, connection, via, label });
    }
  };

  const visit = (current: Bundle.Item, via: ReadonlyArray<Bundle.BundleId>): void =>
    Match.value(current).pipe(
      Match.tag("Resource", ({ resourceId, connection }) => {
        if (resources.has(resourceId)) {
          reach(resourceId, connection ?? null, via, null);
        } else {
          issues.push(Selection.Issue.cases.MissingResource.make({ ruleId, resourceId, via }));
        }
      }),
      Match.tag("Label", ({ label }) => {
        for (const resourceId of labeled.get(label) ?? []) {
          reach(resourceId, null, via, label);
        }
      }),
      Match.tag("Bundle", ({ bundleId }) => {
        if (via.includes(bundleId)) {
          issues.push(Selection.Issue.cases.BundleCycle.make({ ruleId, path: [...via, bundleId] }));
          return;
        }
        const bundle = bundles.get(bundleId);
        if (bundle === undefined) {
          issues.push(Selection.Issue.cases.MissingBundle.make({ ruleId, bundleId, via }));
          return;
        }
        for (const child of bundle.items) {
          visit(child, [...via, bundleId]);
        }
      }),
      Match.exhaustive,
    );

  visit(item, []);
  return { reached, issues };
};

/** Whether one connection of a resource (the only one, for kinds without connections) is on. */
interface State {
  included: boolean;
  enforced: boolean;
  requestable: boolean;
}

interface ResourceState {
  /** By connection, in the order rules first touched them. */
  readonly connections: Map<Resource.ConnectionName, State>;
  readonly steps: Array<Selection.Step>;
}

const isOrgWide = Rule.Owner.isAnyOf(["Org", "Team"]);

/** Whether the cascade mode counts: only additions of org and team rules carry one. */
const effectiveMode = (rule: StoredRule, action: Rule.Action): Rule.CascadeMode =>
  action === "add" && isOrgWide(rule.owner) ? rule.mode : "default";

const outcomeOf = (action: Rule.Action, mode: Rule.CascadeMode, state: State): Selection.Outcome =>
  Match.value(action).pipe(
    Match.when("remove", () => (state.enforced ? ("blocked" as const) : ("removed" as const))),
    Match.when("request", () => (state.enforced ? ("blocked" as const) : ("requestable" as const))),
    Match.when("add", () =>
      Match.value(mode).pipe(
        Match.when("enforce", () => "enforced" as const),
        Match.when("default", () => "included" as const),
        Match.when("optional", () => "offered" as const),
        Match.exhaustive,
      ),
    ),
    Match.exhaustive,
  );

const apply = (state: State, outcome: Selection.Outcome): void =>
  Match.value(outcome).pipe(
    Match.when("included", () => {
      state.included = true;
      state.requestable = false;
    }),
    Match.when("enforced", () => {
      state.included = true;
      state.enforced = true;
      state.requestable = false;
    }),
    Match.when("requestable", () => {
      state.included = false;
      state.requestable = true;
    }),
    Match.when("removed", () => {
      state.included = false;
      state.requestable = false;
    }),
    Match.whenOr("offered", "blocked", () => undefined),
    Match.exhaustive,
  );

/** Connections in the order they are served: `default` first, as it keeps the server's own ID (see `Selection.Entry`). */
export const defaultFirst = (names: ReadonlyArray<Resource.ConnectionName>): ReadonlyArray<Resource.ConnectionName> =>
  names.toSorted((a, b) => Number(b === Resource.defaultConnection) - Number(a === Resource.defaultConnection));

const byResourceId: Order.Order<Selection.Entry> = Order.mapInput(Order.String, (entry) => entry.resource.id);

const byKindThenId: Order.Order<Selection.Entry> = Order.combine(
  Order.mapInput(Order.Number, (entry) => kindOrder[Resource.kindOf(entry.resource.spec)]),
  byResourceId,
);

/** The skill a selected entry serves, if it is a skill resource linked to a skill. */
const skillRefOf = ({ resource }: Selection.Entry): ReadonlyArray<SkillNames.NamedRef> =>
  Resource.ResourceSpec.guards.Skill(resource.spec) &&
  resource.spec.sourceId !== null &&
  resource.spec.skillName !== null
    ? [
        {
          resourceId: resource.id,
          sourceId: resource.spec.sourceId,
          skillName: resource.spec.skillName,
          servedName: resource.spec.servedName ?? resource.spec.skillName,
        },
      ]
    : [];

/**
 * The skills a selection serves, one per served name: its selected skill resources but those a `SkillNameConflict`
 * leaves out (see `SkillNames`).
 */
export const servedSkillsOf = (selection: Selection.Selection): ReadonlyArray<SkillNames.NamedRef> => {
  const left = new Set(
    selection.issues.flatMap((issue) => (Selection.Issue.guards.SkillNameConflict(issue) ? [issue.resourceId] : [])),
  );
  return SkillNames.resolveNames(selection.selected.flatMap(skillRefOf).filter((ref) => !left.has(ref.resourceId)))
    .served;
};

/**
 * A `SkillNameConflict` for every selected skill resource left out because another serves a different skill under the
 * same name. The claim to a name is as strong as the most specific rule that turned the resource on (`rank`), then
 * as old as the resource.
 */
const skillNameConflicts = (
  selected: ReadonlyArray<Selection.Entry>,
  rank: (entry: Selection.Entry) => number,
): ReadonlyArray<Selection.Issue> => {
  const ranked = selected
    .filter((entry) => skillRefOf(entry).length > 0)
    .toSorted(
      Order.combineAll([
        Order.flip(Order.mapInput(Order.Number, rank)),
        Order.mapInput(Order.Number, (entry) => DateTime.toEpochMillis(entry.resource.createdAt)),
        byResourceId,
      ]),
    );
  return SkillNames.resolveNames(ranked.flatMap(skillRefOf)).conflicts.map((conflict) =>
    Selection.Issue.cases.SkillNameConflict.make(conflict),
  );
};

interface TierCandidate {
  readonly placed: Placed;
  readonly action: Rule.Action;
  readonly mode: Rule.CascadeMode;
  readonly via: ReadonlyArray<Bundle.BundleId>;
  readonly label: Resource.Label | null;
  readonly connection: Resource.ConnectionName | null;
  readonly usesConnections: boolean;
  readonly orderIndex: number;
}

/** Whether a rule tightening key matches an MCP server resource. */
const tighteningMatchesServer = (key: string, resource: Resource.Resource): boolean => {
  if (!Resource.ResourceSpec.guards.McpServer(resource.spec)) {
    return false;
  }
  if (Rule.isAllTighteningKey(key)) {
    return true;
  }
  const label = Rule.labelOfTighteningKey(key);
  if (label !== undefined) {
    return Resource.allLabels(resource).includes(label);
  }
  return resource.id === key;
};

/** The selection for the input, with the provenance of every resource a rule touched. */
export const resolve = (input: Input): Selection.Selection => {
  const resourcesById = new Map(input.resources.map((resource) => [resource.id, resource] as const));
  const resourceIds: ReadonlySet<string> = new Set(resourcesById.keys());
  const labeled = new Map<string, Array<Resource.ResourceId>>();
  for (const resource of input.resources.toSorted(Order.mapInput(Order.String, (resource) => resource.id))) {
    for (const label of Resource.allLabels(resource)) {
      labeled.set(label, [...(labeled.get(label) ?? []), resource.id]);
    }
  }
  const bundles: ReadonlyMap<string, BundleDefinition> = new Map(
    input.bundles.map((bundle) => [bundle.id, bundle] as const),
  );
  const contextsById: ReadonlyMap<string, NamedContext.NamedContext> = new Map(
    (input.contexts ?? []).map((context) => [context.id, context] as const),
  );
  const states = new Map<Resource.ResourceId, ResourceState>();
  const tightenings = new Map<Resource.ResourceId, Array<Selection.Tightening>>();
  const issues: Array<Selection.Issue> = [];

  const placed = placeRules(input, contextsById, issues);

  // Rank each placed rule for SkillNameConflict tie-breaking: rules apart only in seq share one rank.
  const specificityRank = new Map<string, number>();
  placed.forEach((entry, index) => {
    const previous = placed[index - 1];
    const sameBucket =
      previous !== undefined &&
      previous.tier === entry.tier &&
      previous.teamPosition === entry.teamPosition &&
      previous.spec.priority === entry.spec.priority &&
      previous.spec.conditionCount === entry.spec.conditionCount &&
      previous.spec.pathDepth === entry.spec.pathDepth &&
      previous.spec.remoteDepth === entry.spec.remoteDepth;
    const rank = previous === undefined ? 0 : (specificityRank.get(previous.rule.id) ?? 0) + (sameBucket ? 0 : 1);
    specificityRank.set(entry.rule.id, rank);
  });

  // Collect tightenings across all applying rules (standalone, label-targeted, and `*` included).
  for (const { rule, contextName, matched } of placed) {
    for (const [key, policy] of Record.toEntries(rule.tighten)) {
      for (const resource of input.resources) {
        if (!tighteningMatchesServer(key, resource)) {
          continue;
        }
        const entry: Selection.Tightening = {
          ruleId: rule.id,
          ruleName: rule.name,
          ruleDescription: rule.description,
          contextId: rule.contextId,
          contextName,
          owner: rule.owner,
          matched,
          policy,
        };
        tightenings.set(resource.id, [...(tightenings.get(resource.id) ?? []), entry]);
      }
    }
  }

  // Group placed rules by (tier, teamPosition) and resolve each tier using the strict domination DAG.
  const tierGroups: Array<Array<Placed>> = [];
  for (const entry of placed) {
    const current = tierGroups.at(-1);
    const first = current?.[0];
    if (
      current !== undefined &&
      first !== undefined &&
      first.tier === entry.tier &&
      first.teamPosition === entry.teamPosition
    ) {
      current.push(entry);
    } else {
      tierGroups.push([entry]);
    }
  }

  for (const group of tierGroups) {
    // Expand every rule in this tier, collecting per-resource candidate steps.
    const byResource = new Map<Resource.ResourceId, Array<TierCandidate>>();
    let orderIndex = 0;
    for (const entry of group) {
      for (const { list, target } of Rule.targetsOf(entry.rule)) {
        const action = Rule.actionOf[list];
        const mode = effectiveMode(entry.rule, action);
        const expansion = expand(entry.rule.id, target, resourceIds, bundles, labeled);
        issues.push(...expansion.issues);
        for (const { resourceId, connection, via, label } of expansion.reached) {
          const resource = resourcesById.get(resourceId);
          // An offer reaching a kind that cannot be granted mid-session (through a bundle or label; rules refuse it
          // by name) is ignored: the resource stays as the other rules leave it.
          if (action === "request" && resource !== undefined && !offerable(resource.spec)) {
            continue;
          }
          const usesConnections = resource !== undefined && Resource.ResourceSpec.guards.McpServer(resource.spec);
          const listForResource = byResource.get(resourceId) ?? [];
          listForResource.push({
            placed: entry,
            action,
            mode,
            via,
            label,
            connection: usesConnections ? connection : null,
            usesConnections,
            orderIndex: orderIndex++,
          });
          byResource.set(resourceId, listForResource);
        }
      }
    }

    for (const [resourceId, candidates] of byResource) {
      const state: ResourceState = states.get(resourceId) ?? { connections: new Map(), steps: [] };
      states.set(resourceId, state);

      // Partition candidates into per-connection buckets; a wildcard removal (connection === null) applies to every
      // connection turned on prior to or within this tier (or `default` if none exist yet).
      const allConnections = new Set<Resource.ConnectionName>(state.connections.keys());
      for (const candidate of candidates) {
        if (candidate.connection !== null) {
          allConnections.add(candidate.connection);
        } else if (candidate.action !== "remove") {
          allConnections.add(Resource.defaultConnection);
        }
      }
      if (allConnections.size === 0) {
        allConnections.add(Resource.defaultConnection);
      }

      const tierSteps: Array<{
        readonly isMaximal: boolean;
        readonly phase: number;
        readonly orderIndex: number;
        readonly connIndex: number;
        readonly step: Selection.Step;
      }> = [];
      let connIndex = 0;
      for (const connKey of allConnections) {
        const myConnIndex = connIndex;
        connIndex += 1;
        const touching = candidates.filter((candidate) =>
          candidate.connection !== null
            ? candidate.connection === connKey
            : candidate.action === "remove" || connKey === Resource.defaultConnection,
        );
        if (touching.length === 0) {
          continue;
        }

        // Compute maximal (undominated) candidates for this (resource, connection) in this tier.
        // Dominated candidates run first in topological order (recording provenance and preserving `enforce`);
        // maximal candidates run last, ordered by action phase `add` -> `request` -> `remove` (`off` beats `on`).
        const dominated: Array<TierCandidate> = [];
        const maximal: Array<TierCandidate> = [];
        for (const candidate of touching) {
          const isDominated = touching.some(
            (other) =>
              other.placed.rule.id !== candidate.placed.rule.id && dominates(other.placed.spec, candidate.placed.spec),
          );
          if (isDominated) {
            dominated.push(candidate);
          } else {
            maximal.push(candidate);
          }
        }
        maximal.sort((a, b) => {
          const phaseDiff = actionPhase[a.action] - actionPhase[b.action];
          if (phaseDiff !== 0) {
            return phaseDiff;
          }
          return a.orderIndex - b.orderIndex;
        });

        const record = (candidate: TierCandidate, isMaximal: boolean) => {
          const current = state.connections.get(connKey) ?? { included: false, enforced: false, requestable: false };
          state.connections.set(connKey, current);
          const outcome = outcomeOf(candidate.action, candidate.mode, current);
          apply(current, outcome);
          tierSteps.push({
            isMaximal,
            phase: isMaximal ? actionPhase[candidate.action] : 0,
            orderIndex: candidate.orderIndex,
            connIndex: myConnIndex,
            step: {
              ruleId: candidate.placed.rule.id,
              ruleName: candidate.placed.rule.name,
              ruleDescription: candidate.placed.rule.description,
              contextId: candidate.placed.rule.contextId,
              contextName: candidate.placed.contextName,
              owner: candidate.placed.rule.owner,
              matched: candidate.placed.matched,
              action: candidate.action,
              mode: candidate.mode,
              via: candidate.via,
              label: candidate.label,
              connection: candidate.usesConnections ? connKey : null,
              outcome,
            },
          });
        };
        for (const candidate of dominated) {
          record(candidate, false);
        }
        for (const candidate of maximal) {
          record(candidate, true);
        }
      }
      tierSteps.sort((a, b) => {
        if (a.isMaximal !== b.isMaximal) {
          return a.isMaximal ? 1 : -1;
        }
        if (a.phase !== b.phase) {
          return a.phase - b.phase;
        }
        if (a.orderIndex !== b.orderIndex) {
          return a.orderIndex - b.orderIndex;
        }
        return a.connIndex - b.connIndex;
      });
      for (const item of tierSteps) {
        state.steps.push(item.step);
      }
    }
  }

  const granted = new Map<Resource.ResourceId, Set<Resource.ConnectionName>>();
  for (const grant of input.grants ?? []) {
    const resource = resourcesById.get(grant.resourceId);
    if (
      resource === undefined ||
      (grant.expiresAt !== null && input.now !== undefined && DateTime.isLessThanOrEqualTo(grant.expiresAt, input.now))
    ) {
      continue;
    }
    const key = Resource.ResourceSpec.guards.McpServer(resource.spec) ? grant.connection : Resource.defaultConnection;
    const current = states.get(grant.resourceId)?.connections.get(key);
    if (current?.requestable === true) {
      current.requestable = false;
      current.included = true;
      granted.set(grant.resourceId, new Set([...(granted.get(grant.resourceId) ?? []), key]));
    }
  }

  const selected: Array<Selection.Entry> = [];
  const requestable: Array<Selection.Entry> = [];
  const excluded: Array<Selection.Entry> = [];
  for (const [resourceId, state] of states) {
    const resource = resourcesById.get(resourceId);
    if (resource === undefined) {
      continue;
    }
    const isServer = Resource.ResourceSpec.guards.McpServer(resource.spec);
    const own = tightenings.get(resourceId) ?? [];
    const base = {
      resource,
      steps: state.steps,
      tightenings: isServer ? own : [],
    };
    const on = defaultFirst([...state.connections].flatMap(([key, current]) => (current.included ? [key] : [])));
    const asked = defaultFirst([...state.connections].flatMap(([key, current]) => (current.requestable ? [key] : [])));
    const grantedHere = on.filter((key) => granted.get(resourceId)?.has(key) === true);
    if (on.length > 0) {
      selected.push({
        ...base,
        connections: isServer ? on : [],
        requestable: isServer ? asked : [],
        granted: grantedHere,
      });
    } else if (asked.length > 0) {
      requestable.push({ ...base, connections: [], requestable: asked, granted: [] });
    } else {
      excluded.push({ ...base, connections: [], requestable: [], granted: [] });
    }
  }
  selected.sort(byKindThenId);
  requestable.sort(byKindThenId);
  excluded.sort(byKindThenId);
  issues.push(
    ...skillNameConflicts(selected, (entry) =>
      Math.max(
        -1,
        ...entry.steps.flatMap((step) =>
          step.outcome === "included" || step.outcome === "enforced" ? [specificityRank.get(step.ruleId) ?? -1] : [],
        ),
      ),
    ),
  );

  return {
    client: input.client,
    context: input.context,
    signals: input.signals,
    teams: input.teams,
    selected,
    requestable,
    excluded,
    issues,
  };
};

/** The user's teams in the order their rules apply: by name, then ID. */
export const orderTeams = (teams: ReadonlyArray<Selection.TeamRef>): ReadonlyArray<Selection.TeamRef> =>
  teams.toSorted(
    Order.combine(
      Order.mapInput(Order.String, (team) => team.name),
      Order.mapInput(Order.String, (team) => team.id),
    ),
  );

/** Whom a rule belongs to, as a provenance line names it: `org`, `team Backend`, `me`. */
export const ownerLabel = (owner: Rule.Owner, teams: ReadonlyArray<Selection.TeamRef>): string =>
  Rule.Owner.match(owner, {
    Org: () => "org",
    Team: ({ teamId }) => `team ${teams.find((team) => team.id === teamId)?.name ?? teamId}`,
    User: () => "me",
  });

/**
 * Conditions as a provenance line names them: each signal group, then the paths and remotes, `|` between the values
 * of one: `harness:codex | harness:opencode, work, path /w/*`.
 */
export const conditionsLabel = (when: Rule.Conditions): string =>
  [
    ...ContextSignal.groups(when.signals ?? []).map((group) => group.signals.join(" | ")),
    ...(when.path === undefined ? [] : [`path ${when.path.join(" | ")}`]),
    ...(when.gitRemote === undefined ? [] : [`remote ${when.gitRemote.join(" | ")}`]),
  ].join(", ");

/** A rule's owner and what of its conditions matched: `me when client:laptop, path /w/*`. */
export const ruleLabel = (owner: Rule.Owner, matched: Rule.Conditions, selection: Selection.Selection): string => {
  const conditions = conditionsLabel(matched);
  return conditions === ""
    ? ownerLabel(owner, selection.teams)
    : `${ownerLabel(owner, selection.teams)} when ${conditions}`;
};

/**
 * One rule step of a resource's provenance, as a line:
 * `"Backend stack" [Work] (team Backend when path /w/*): add (enforce) via base -> enforced`.
 */
export const describeStep = (step: Selection.Step, selection: Selection.Selection): string => {
  const mode = step.action === "add" && step.mode !== "default" ? ` (${step.mode})` : "";
  const via = step.via.length === 0 ? "" : ` via ${step.via.join(" > ")}`;
  const label = step.label === null ? "" : ` by label ${step.label}`;
  const connection =
    step.connection === null || step.connection === Resource.defaultConnection
      ? ""
      : ` with connection ${step.connection}`;
  const contextPart = step.contextName === null ? "" : ` [${step.contextName}]`;
  const where = ruleLabel(step.owner, step.matched, selection);
  const note = step.ruleDescription === "" ? "" : ` — ${step.ruleDescription}`;
  return `"${step.ruleName}"${contextPart} (${where}): ${step.action}${mode}${connection}${via}${label} -> ${step.outcome}${note}`;
};
