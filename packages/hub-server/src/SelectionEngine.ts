/**
 * Resolves a selection: which resources a user gets on a client in a context, and why. Pure, so it is tested
 * exhaustively without a database; `Configuration` loads its input.
 *
 * Semantics (after agx's additive directory scopes):
 *
 * - A rule applies when all its conditions hold (`Rule.Conditions`): each group of its tags (by key) by any of
 *   them among the context's tags (`ContextTag`), its path and Git remote patterns by any of them. A rule without
 *   conditions always applies.
 * - Rules apply by owner tier: org, then the user's teams (by name, then ID), then the user's own. Within a tier the
 *   less specific rule applies first, so the more specific one wins: fewer conditions (tag groups, path, remote)
 *   first, then the shallower matching path or remote pattern (fewer `/`-separated segments), then the older rule.
 * - A rule's targets apply list by list (`on`, `offer`, `off`, see `Rule.TargetLists`), each list in its order; each
 *   names a resource, a bundle or a tag. So a rule turning a bundle on and one resource of it off leaves that one off.
 *   A tag reaches every resource that has it when the selection is resolved, so resources tagged later are included. A bundle expands, recursively, into its resources before the
 *   rule applies, so removing a bundle removes each of its resources and a deeper rule can remove one resource an
 *   inherited bundle added (and a still deeper one add it back).
 * - `add` (the `on` list) turns resources on; for an org or team rule its cascade mode decides how: `default` on, `enforce` on and
 *   immune to every later removal, `optional` only offered (off until a later rule adds it). A user's own additions
 *   are `default`.
 * - `remove` (the `off` list) turns resources off, unless they are enforced: then the removal is recorded as `blocked`.
 * - `request` (the `offer` list) puts resources on request: off, but listed as requestable (`Selection.requestable`), so the harness sees
 *   them and may ask the user for them. It follows the same precedence as `add` and `remove`; an enforced resource
 *   stays on (`blocked`). A grant of the connection's session (`Input.grants`) turns a connection that ends up on
 *   request on, after every rule; it does nothing to one that is on or off.
 * - Tool policy: a rule may tighten the policy of MCP servers it turns on or offers (`Rule.Tightenings`). Every
 *   applying rule's tightening counts, whatever later rules turn on or off, and a call gets the strictest of them and
 *   the server's own (`Selection.policiesOf`, `Resource.toolPolicy`): `block` there is final.
 * - A rule past its `expiresAt` (at `Input.now`) does not apply, nor does a grant past its own.
 * - A missing resource or bundle, or a bundle cycle, is reported as an issue; the rest of the rule still applies.
 * - Selected skill resources serving different skills under one served name serve only one: the one a more specific
 *   rule turned on (a later tier or team, more conditions, a deeper pattern), then the older resource.
 *   Each one left out is a `SkillNameConflict` issue (see `SkillNames`).
 * - An MCP server is turned on with one of the user's connections: the one a resource item names, else `default`.
 *   Each connection is on or off on its own, so one server may be on with several (each served apart, see
 *   `UpstreamTools`); a removal that names none turns every connection of it off. Other kinds ignore connections.
 */
import type * as Bundle from "@agx-hub/domain/Bundle";
import type * as Client from "@agx-hub/domain/Client";
import * as ContextTag from "@agx-hub/domain/ContextTag";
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
  /** The organization's org and team rules, and the user's own rules. */
  readonly rules: ReadonlyArray<StoredRule>;
  /** The user's teams; rules of other teams do not apply. */
  readonly teams: ReadonlyArray<Selection.TeamRef>;
  readonly client: Client.ClientRef | null;
  readonly context: Selection.Context;
  /** The context's tags: the client's, the harness's and the request's (see `contextTags`). */
  readonly tags: ReadonlyArray<ContextTag.ContextTag>;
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

/** The tags of a context, each once, sorted: what its client and harness give it, and the tags given besides. */
export const contextTags = (
  client: { readonly slug: string; readonly tags: ReadonlyArray<string> } | null,
  harness: string | null,
  ...given: ReadonlyArray<ReadonlyArray<string>>
): ReadonlyArray<ContextTag.ContextTag> =>
  ContextTag.union(
    client === null ? [] : ContextTag.ofClient(client),
    harness === null ? [] : [ContextTag.harness(harness)],
    ...given,
  );

const kindOrder: Record<Resource.ResourceKind, number> = { mcp_server: 0, skill: 1, instructions: 2, prompt: 3 };

const tierOrder: Record<Rule.OwnerKind, number> = { org: 0, team: 1, user: 2 };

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
 * `git@github.com:org/repo.git`, `ssh://git@github.com:22/org/repo` and `https://github.com/org/repo` are all
 * `github.com/org/repo`.
 */
export const normalizeGitRemote = (remote: string): string => {
  let rest = remote.trim();
  const scheme = /^[a-z][a-z0-9+.-]*:\/\//i.exec(rest);
  if (scheme === null) {
    // scp-like `user@host:path`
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
  readonly tags: ReadonlyArray<string>;
}

/**
 * The values of each of the rule's conditions that match where the connection is (for `tags`, the context's tags that
 * hold each group); `undefined` unless every condition, and every tag group, has one.
 */
export const matchConditions = (when: Rule.Conditions, where: Where): Rule.Conditions | undefined => {
  const { context } = where;
  const tags = new Set(where.tags);
  const matched: { -readonly [K in Rule.ConditionKind]?: ReadonlyArray<string> } = {};
  if (when.tags !== undefined && when.tags.length > 0) {
    const hits: Array<string> = [];
    for (const group of ContextTag.groups(when.tags)) {
      const held = group.tags.filter((tag) => tags.has(tag));
      if (held.length === 0) {
        return undefined;
      }
      hits.push(...held);
    }
    matched.tags = hits;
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

/** How deep the matched path or remote patterns reach: the most segments of any. */
const matchedDepth = (matched: Rule.Conditions): number =>
  Math.max(
    0,
    ...(matched.path ?? []).map(segmentCount),
    ...(matched.gitRemote ?? []).map((pattern) => segmentCount(normalizeGitRemote(pattern))),
  );

interface Placed {
  readonly rule: StoredRule;
  readonly matched: Rule.Conditions;
  /** Tier, team order, number of conditions, matched pattern depth, then creation order. */
  readonly key: readonly [number, number, number, number, number];
}

/** Rules in the order they apply. */
const byKey: Order.Order<Placed> = Order.mapInput(
  Order.Tuple([Order.Number, Order.Number, Order.Number, Order.Number, Order.Number]),
  (placed) => placed.key,
);

/** How specific a rule is: its place in the order but for its age. */
const bySpecificity: Order.Order<Placed> = Order.mapInput(
  Order.Tuple([Order.Number, Order.Number, Order.Number, Order.Number]),
  ({ key: [tier, team, conditions, depth] }) => [tier, team, conditions, depth] as const,
);

/** The rules that apply to the input, placed, in the order they apply. */
const placeRules = (input: Input): ReadonlyArray<Placed> => {
  const teamOrder = new Map(input.teams.map((team, index) => [team.id, index] as const));
  const placed: Array<Placed> = [];
  for (const rule of input.rules) {
    if (input.now !== undefined && Rule.isExpired(rule, input.now)) {
      continue;
    }
    const position = Rule.Owner.match(rule.owner, {
      Org: () => 0,
      Team: ({ teamId }) => teamOrder.get(teamId),
      User: () => 0,
    });
    const matched = position === undefined ? undefined : matchConditions(rule.when, input);
    if (position !== undefined && matched !== undefined) {
      placed.push({
        rule,
        matched,
        key: [
          tierOrder[Rule.ownerKindOf(rule.owner)],
          position,
          Rule.conditionCount(rule.when),
          matchedDepth(matched),
          rule.seq,
        ],
      });
    }
  }
  placed.sort(byKey);
  return placed;
};

interface Reached {
  readonly resourceId: Resource.ResourceId;
  /** The connection the resource item named; `null` when it named none or the resource was reached by a tag. */
  readonly connection: Resource.ConnectionName | null;
  readonly via: ReadonlyArray<Bundle.BundleId>;
  readonly tag: Resource.Tag | null;
}

interface Expansion {
  readonly reached: ReadonlyArray<Reached>;
  readonly issues: ReadonlyArray<Selection.Issue>;
}

/**
 * The resources an item reaches, each once, through the first path found depth-first; with the missing resources and
 * bundles and the cycles met on the way. A tag reaches every resource `tagged` lists for it, in that order; a tag
 * nothing has reaches nothing, which is no issue (resources may be tagged later).
 */
export const expand = (
  ruleId: Rule.RuleId,
  item: Bundle.Item,
  resources: ReadonlySet<string>,
  bundles: ReadonlyMap<string, BundleDefinition>,
  tagged: ReadonlyMap<string, ReadonlyArray<Resource.ResourceId>> = new Map(),
): Expansion => {
  const reached: Array<Reached> = [];
  const seen = new Set<string>();
  const issues: Array<Selection.Issue> = [];

  const reach = (
    resourceId: Resource.ResourceId,
    connection: Resource.ConnectionName | null,
    via: ReadonlyArray<Bundle.BundleId>,
    tag: Resource.Tag | null,
  ) => {
    const key = `${resourceId} ${connection ?? ""}`;
    if (!seen.has(key)) {
      seen.add(key);
      reached.push({ resourceId, connection, via, tag });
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
      Match.tag("Tag", ({ tag }) => {
        for (const resourceId of tagged.get(tag) ?? []) {
          reach(resourceId, null, via, tag);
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

/** The selection for the input, with the provenance of every resource a rule touched. */
export const resolve = (input: Input): Selection.Selection => {
  const resourcesById = new Map(input.resources.map((resource) => [resource.id, resource] as const));
  const resourceIds: ReadonlySet<string> = new Set(resourcesById.keys());
  const tagged = new Map<string, Array<Resource.ResourceId>>();
  for (const resource of input.resources.toSorted(Order.mapInput(Order.String, (resource) => resource.id))) {
    for (const tag of Resource.allTags(resource)) {
      tagged.set(tag, [...(tagged.get(tag) ?? []), resource.id]);
    }
  }
  const bundles: ReadonlyMap<string, BundleDefinition> = new Map(
    input.bundles.map((bundle) => [bundle.id, bundle] as const),
  );
  const states = new Map<Resource.ResourceId, ResourceState>();
  const tightenings = new Map<Resource.ResourceId, Array<Selection.Tightening>>();
  const issues: Array<Selection.Issue> = [];

  const placed = placeRules(input);
  // Each rule's rank by `bySpecificity`: rules apart only in age share one.
  const specificity = new Map<string, number>();
  placed.forEach((entry, index) => {
    const previous = placed[index - 1];
    const rank =
      previous === undefined
        ? 0
        : (specificity.get(previous.rule.id) ?? 0) + (bySpecificity(previous, entry) === 0 ? 0 : 1);
    specificity.set(entry.rule.id, rank);
  });
  for (const { rule, matched } of placed) {
    for (const [id, policy] of Record.toEntries(rule.tighten)) {
      tightenings.set(id, [...(tightenings.get(id) ?? []), { ruleId: rule.id, owner: rule.owner, matched, policy }]);
    }
    for (const { list, target } of Rule.targetsOf(rule)) {
      const action = Rule.actionOf[list];
      const mode = effectiveMode(rule, action);
      const expansion = expand(rule.id, target, resourceIds, bundles, tagged);
      issues.push(...expansion.issues);
      for (const { resourceId, connection, via, tag } of expansion.reached) {
        const resource = resourcesById.get(resourceId);
        const usesConnections = resource !== undefined && Resource.ResourceSpec.guards.McpServer(resource.spec);
        const state: ResourceState = states.get(resourceId) ?? { connections: new Map(), steps: [] };
        states.set(resourceId, state);
        const named = usesConnections ? connection : null;
        // A removal naming no connection turns off each one turned on so far; anything else concerns one connection.
        const touched =
          action === "remove" && named === null && state.connections.size > 0
            ? [...state.connections.keys()]
            : [named ?? Resource.defaultConnection];
        for (const key of touched) {
          const current = state.connections.get(key) ?? { included: false, enforced: false, requestable: false };
          state.connections.set(key, current);
          const outcome = outcomeOf(action, mode, current);
          apply(current, outcome);
          state.steps.push({
            ruleId: rule.id,
            owner: rule.owner,
            matched,
            action,
            mode,
            via,
            tag,
            connection: usesConnections ? key : null,
            outcome,
          });
        }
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
          step.outcome === "included" || step.outcome === "enforced" ? [specificity.get(step.ruleId) ?? -1] : [],
        ),
      ),
    ),
  );

  return {
    client: input.client,
    context: input.context,
    tags: input.tags,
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
 * Conditions as a provenance line names them: each tag group, then the paths and remotes, `|` between the values of
 * one: `harness:codex | harness:opencode, work, path /w/*`.
 */
export const conditionsLabel = (when: Rule.Conditions): string =>
  [
    ...ContextTag.groups(when.tags ?? []).map((group) => group.tags.join(" | ")),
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

/** One rule step of a resource's provenance, as a line: `team Backend: add (enforce) via bundle base -> enforced`. */
export const describeStep = (step: Selection.Step, selection: Selection.Selection): string => {
  const mode = step.action === "add" && step.mode !== "default" ? ` (${step.mode})` : "";
  const via = step.via.length === 0 ? "" : ` via ${step.via.join(" > ")}`;
  const connection =
    step.connection === null || step.connection === Resource.defaultConnection
      ? ""
      : ` with connection ${step.connection}`;
  return `${ruleLabel(step.owner, step.matched, selection)}: ${step.action}${mode}${connection}${via} -> ${step.outcome}`;
};
