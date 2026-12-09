import * as Bundle from "@agx-hub/domain/Bundle";
import * as ContextTag from "@agx-hub/domain/ContextTag";
import * as Harness from "@agx-hub/domain/Harness";
import * as Organization from "@agx-hub/domain/Organization";
import * as Resource from "@agx-hub/domain/Resource";
import * as Rule from "@agx-hub/domain/Rule";
import * as Session from "@agx-hub/domain/Session";
import * as Skill from "@agx-hub/domain/Skill";
import * as Team from "@agx-hub/domain/Team";
import type * as Selection from "@agx-hub/domain/Selection";
import * as DateTime from "effect/DateTime";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Order from "effect/Order";
import * as Schema from "effect/Schema";
import * as SchemaIssue from "effect/SchemaIssue";
import { AuthStore } from "./AuthStore.ts";
import { BundleStore } from "./BundleStore.ts";
import { ClientStore } from "./ClientStore.ts";
import * as EventBus from "./EventBus.ts";
import * as Clients from "./Clients.ts";
import { McpContextStore } from "./McpContextStore.ts";
import * as Organizations from "./Organizations.ts";
import * as RandomId from "./RandomId.ts";
import { ResourceStore } from "./ResourceStore.ts";
import type { InstructionSnapshot } from "./ResourceStore.ts";
import { RuleStore } from "./RuleStore.ts";
import { SkillSourceStore } from "./SkillSourceStore.ts";
import * as SelectionEngine from "./SelectionEngine.ts";
import * as MemberAccess from "./MemberAccess.ts";
import * as Transactions from "./Transactions.ts";
import { Configuration } from "./Configuration.ts";

/** Rule failures sharing cannot run into: it names an existing resource, a checked team, and the caller themselves. */
const impossibleRuleErrors = {
  InvalidRequest: Effect.die,
  MemberNotFound: Effect.die,
  BundleNotFound: Effect.die,
} as const;

/** A schema issue as Effect words it (`SchemaError.message`). */
const formatIssue = SchemaIssue.makeFormatterDefault();

const decodeConditions = Schema.decodeEffect(Rule.Conditions);
const isSourceId = Schema.is(Skill.SkillSourceId);

/** `run`, then `announce` with the same arguments once it succeeded. */
const announcing =
  <Args extends ReadonlyArray<unknown>, A, E>(
    run: (...args: Args) => Effect.Effect<A, E>,
    announce: (...args: Args) => Effect.Effect<void>,
  ) =>
  (...args: Args): Effect.Effect<A, E> =>
    Effect.tap(run(...args), () => announce(...args));

// A shared credential goes to whoever a server applies to, sent to the server's URL; a personal server's owner points
// that URL anywhere, so a shared credential on one would hand them the organization's secret.
const refuseSharedOnPersonal = (spec: Resource.ResourceSpec, ownerId: Session.UserId | null) =>
  ownerId !== null && Resource.ResourceSpec.guards.McpServer(spec) && Resource.sharedCredentialIds(spec.auth).length > 0
    ? Effect.fail(
        new Session.Forbidden({
          message:
            "A personal MCP server cannot use a shared credential; an owner or admin shares it with a team or everyone first",
        }),
      )
    : Effect.void;

const nonEmptyMessage = (message: string | undefined): string | null => {
  const trimmed = message?.trim();
  return trimmed === undefined || trimmed.length === 0 ? null : trimmed;
};

/**
 * The first path, depth-first, by which the bundle graph leads from `start` back to it (starting and ending with
 * `start`); `None` when no cycle runs through it.
 */
const findCycle = (
  start: Bundle.BundleId,
  graph: ReadonlyMap<Bundle.BundleId, ReadonlyArray<Bundle.Item>>,
): Option.Option<ReadonlyArray<Bundle.BundleId>> => {
  const visited = new Set<Bundle.BundleId>();
  const visit = (
    current: Bundle.BundleId,
    path: ReadonlyArray<Bundle.BundleId>,
  ): Option.Option<ReadonlyArray<Bundle.BundleId>> => {
    for (const item of graph.get(current) ?? []) {
      if (!Bundle.Item.guards.Bundle(item)) {
        continue;
      }
      if (item.bundleId === start) {
        return Option.some([...path, start]);
      }
      if (!visited.has(item.bundleId)) {
        visited.add(item.bundleId);
        const found = visit(item.bundleId, [...path, item.bundleId]);
        if (Option.isSome(found)) {
          return found;
        }
      }
    }
    return Option.none();
  };
  return visit(start, [start]);
};

/** Targets each once, in the order first given. */
const uniqueTargets = (targets: ReadonlyArray<Bundle.Item>): ReadonlyArray<Bundle.Item> =>
  targets.filter((target, index) => targets.findIndex((other) => Rule.sameTarget(other, target)) === index);

/** A target as an error message names it. */
const targetLabel = (target: Bundle.Item): string =>
  Bundle.Item.match(target, {
    Resource: ({ resourceId, connection }) =>
      connection === undefined ? resourceId : `${resourceId} with connection ${connection}`,
    Bundle: ({ bundleId }) => `Bundle ${bundleId}`,
    Tag: ({ tag }) => `Tag ${tag}`,
  });

/**
 * A rule's lists with targets put in lists: each leaves the list it was in, and joins the end of its new one unless
 * it is there already.
 */
const putInLists = (current: Rule.TargetLists, put: Rule.TargetLists): Rule.TargetLists => {
  const moved = Rule.targetsOf(put).map(({ target }) => target);
  const listed = (list: Rule.List) =>
    uniqueTargets([
      ...current[list].filter(
        (target) =>
          !moved.some((other) => Rule.sameTarget(other, target)) ||
          put[list].some((other) => Rule.sameTarget(other, target)),
      ),
      ...put[list],
    ]);
  return { on: listed("on"), offer: listed("offer"), off: listed("off") };
};

/** The servers a rule may tighten the policy of: the resources it turns on or offers. */
const tightenableIn = (targets: Rule.TargetLists): ReadonlySet<string> =>
  new Set(
    [...targets.on, ...targets.offer].flatMap((target) =>
      Bundle.Item.guards.Resource(target) ? [target.resourceId] : [],
    ),
  );

/** Tightenings of the servers a rule still turns on or offers: one of a server it no longer does goes. */
const keptTightenings = (tighten: Rule.Tightenings, targets: Rule.TargetLists): Rule.Tightenings => {
  const tightenable = tightenableIn(targets);
  return Object.fromEntries(Object.entries(tighten).filter(([resourceId]) => tightenable.has(resourceId)));
};

const isOrgWide: (owner: Rule.Owner) => boolean = Rule.Owner.isAnyOf(["Org", "Team"]);

/** What a selection does with a resource target and its connection, as the action a rule would take for it. */
const stateIn = (
  selection: Selection.Selection,
  target: Extract<Bundle.Item, { readonly _tag: "Resource" }>,
): Rule.Action => {
  const connection = target.connection ?? Resource.defaultConnection;
  const has = (
    entries: ReadonlyArray<Selection.Entry>,
    connections: (entry: Selection.Entry) => ReadonlyArray<string>,
  ) =>
    entries.some(
      (entry) =>
        entry.resource.id === target.resourceId &&
        (!Resource.ResourceSpec.guards.McpServer(entry.resource.spec) || connections(entry).includes(connection)),
    );
  if (has(selection.selected, (entry) => entry.connections)) {
    return "add";
  }
  return has(selection.requestable, (entry) => entry.requestable) ? "request" : "remove";
};

export const makeConfiguration = Effect.fn("makeConfiguration")(function* () {
  const resources = yield* ResourceStore;
  const bundles = yield* BundleStore;
  const rules = yield* RuleStore;
  const authStore = yield* AuthStore;
  const clientStore = yield* ClientStore;
  const contextStore = yield* McpContextStore;
  const sourceStore = yield* SkillSourceStore;
  const transactions = yield* Transactions.Transactions;
  const clients = yield* Clients.Clients;
  const organizations = yield* Organizations.Organizations;
  const events = yield* EventBus.EventBus;
  const random = yield* SecureRandom.SecureRandom;

  // Resources: an organization's resources, read and changed as a member, with the member's permissions checked.

  const listResources = Effect.fn("Configuration.listResources")(function* (organizationId: Session.OrganizationId) {
    return yield* resources.list(organizationId);
  });

  const getResource = Effect.fn("Configuration.getResource")(function* (
    organizationId: Session.OrganizationId,
    resourceId: Resource.ResourceId,
  ) {
    const found = yield* resources.find({ organizationId, resourceId });
    if (Option.isNone(found)) {
      return yield* new Resource.ResourceNotFound({ resourceId });
    }
    return found.value;
  });

  const authorOf = Effect.fn("Configuration.authorOf")(function* (userId: Session.UserId | null) {
    if (userId === null) {
      return null;
    }
    const found = yield* authStore.user(userId);
    return Option.match(found, {
      onNone: () => null,
      onSome: (user): Resource.InstructionAuthor => ({ id: userId, name: user.name === "" ? user.email : user.name }),
    });
  });

  const recordInstructionVersion = Effect.fn("Configuration.recordInstructionVersion")(function* (
    organizationId: Session.OrganizationId,
    resourceId: Resource.ResourceId,
    snapshot: InstructionSnapshot,
    actorUserId: Session.UserId | null,
    message: string | null,
  ) {
    const author = yield* authorOf(actorUserId);
    yield* resources.recordInstructionVersion({ organizationId, resourceId, snapshot, author, message });
  });

  const createResource = Effect.fn("Configuration.createResource")(function* (
    organizationId: Session.OrganizationId,
    request: Resource.CreateResource,
    ownerId: Session.UserId | null,
    actorUserId: Session.UserId | null,
  ) {
    yield* refuseSharedOnPersonal(request.spec, ownerId);
    const draft = ownerId !== null && request.draft === true;
    const inserted = yield* transactions.run(
      Effect.gen(function* () {
        const inserted = yield* resources.insert({
          organizationId,
          id: request.id,
          name: request.name,
          description: request.description,
          spec: request.spec,
          ownerId,
          draft,
          tags: request.tags ?? [],
        });
        if (!inserted) {
          return false;
        }
        if (Resource.ResourceSpec.guards.Instructions(request.spec)) {
          yield* recordInstructionVersion(
            organizationId,
            request.id,
            {
              name: request.name,
              description: request.description,
              content: request.spec.content,
              order: request.spec.order,
            },
            actorUserId,
            nonEmptyMessage(request.message),
          );
        }
        return true;
      }),
    );
    if (!inserted) {
      return yield* new Resource.ResourceIdTaken({ resourceId: request.id });
    }
    // Inserted just now.
    return yield* getResource(organizationId, request.id).pipe(Effect.catchTag("ResourceNotFound", Effect.die));
  });

  const updateResource = Effect.fn("Configuration.updateResource")(function* (
    organizationId: Session.OrganizationId,
    resourceId: Resource.ResourceId,
    request: Resource.UpdateResource,
    actorUserId: Session.UserId | null,
  ) {
    const current = yield* getResource(organizationId, resourceId);
    if (Resource.kindOf(current.spec) !== Resource.kindOf(request.spec)) {
      return yield* new Resource.ResourceKindChanged({ resourceId, kind: Resource.kindOf(current.spec) });
    }
    yield* refuseSharedOnPersonal(request.spec, current.ownerId);
    const message = nonEmptyMessage(request.message);
    yield* transactions.run(
      Effect.gen(function* () {
        const updated = yield* resources.update({
          organizationId,
          resourceId,
          name: request.name,
          description: request.description,
          spec: request.spec,
          tags: request.tags ?? current.tags,
        });
        if (
          updated &&
          Resource.ResourceSpec.guards.Instructions(request.spec) &&
          Resource.ResourceSpec.guards.Instructions(current.spec)
        ) {
          const changed =
            current.name !== request.name ||
            current.description !== request.description ||
            current.spec.content !== request.spec.content ||
            current.spec.order !== request.spec.order;
          if (changed || message !== null) {
            yield* recordInstructionVersion(
              organizationId,
              resourceId,
              {
                name: request.name,
                description: request.description,
                content: request.spec.content,
                order: request.spec.order,
              },
              actorUserId,
              message,
            );
          }
        }
      }),
    );
    return yield* getResource(organizationId, resourceId);
  });

  /** Deletes the resource; rules it leaves without targets go too. */
  const removeResource = Effect.fn("Configuration.removeResource")(function* (
    organizationId: Session.OrganizationId,
    resourceId: Resource.ResourceId,
  ) {
    const deleted = yield* transactions.run(
      Effect.tap(resources.delete({ organizationId, resourceId }), () => rules.deleteEmptyIn(organizationId)),
    );
    if (!deleted) {
      return yield* new Resource.ResourceNotFound({ resourceId });
    }
  });

  const visibleResources = Effect.fn("Configuration.visibleResources")(function* (member: MemberAccess.Member) {
    const all = yield* listResources(member.membership.id);
    const manages = MemberAccess.isManager(member.membership);
    return all.filter((resource) => MemberAccess.visibleTo(resource, member.userId, manages));
  });

  const visibleResource = Effect.fn("Configuration.visibleResource")(function* (
    member: MemberAccess.Member,
    resourceId: Resource.ResourceId,
  ) {
    const resource = yield* getResource(member.membership.id, resourceId);
    if (!MemberAccess.visibleTo(resource, member.userId, MemberAccess.isManager(member.membership))) {
      return yield* new Resource.ResourceNotFound({ resourceId });
    }
    return resource;
  });

  const changeableResource = Effect.fn("Configuration.changeableResource")(function* (
    member: MemberAccess.Member,
    resourceId: Resource.ResourceId,
  ) {
    const resource = yield* visibleResource(member, resourceId);
    if (!MemberAccess.mayChange(resource, member.userId, MemberAccess.isManager(member.membership))) {
      return yield* new Session.Forbidden({ message: "Only owners and admins change the organization's resources" });
    }
    return resource;
  });

  /**
   * Fails unless the member sees the source a skill resource names (`SkillSources.visibleTo`): a personal source's
   * skills are served through a resource, so naming another member's would read their private repository. Only a
   * manager, who sees every source, makes one the organization's by sharing it.
   */
  const requireSourceVisible = Effect.fn("Configuration.requireSourceVisible")(function* (
    member: MemberAccess.Member,
    spec: Resource.ResourceSpec,
  ) {
    if (!Resource.ResourceSpec.guards.Skill(spec) || MemberAccess.isManager(member.membership)) {
      return;
    }
    const sourceId = spec.sourceId;
    // An ID no source can have names none.
    const source =
      sourceId !== null && isSourceId(sourceId)
        ? yield* sourceStore.find({ organizationId: member.membership.id, sourceId })
        : Option.none();
    const owner = Option.match(source, { onNone: () => null, onSome: (row) => row.owner_user_id });
    if (owner !== null && owner !== member.userId) {
      return yield* new Session.Forbidden({ message: `There is no skill source ${spec.sourceId} you can use` });
    }
  });

  const createResourceAs = Effect.fn("Configuration.createResourceAs")(function* (
    member: MemberAccess.Member,
    request: Resource.CreateResource,
  ) {
    const personal = request.personal === true || request.draft === true;
    if (!personal) {
      yield* MemberAccess.requireManager(
        member,
        "Members add resources for themselves; owners and admins share them with others",
      );
    }
    yield* requireSourceVisible(member, request.spec);
    return yield* createResource(member.membership.id, request, personal ? member.userId : null, member.userId);
  });

  const updateResourceAs = Effect.fn("Configuration.updateResourceAs")(function* (
    member: MemberAccess.Member,
    resourceId: Resource.ResourceId,
    request: Resource.UpdateResource,
  ) {
    yield* changeableResource(member, resourceId);
    yield* requireSourceVisible(member, request.spec);
    return yield* updateResource(member.membership.id, resourceId, request, member.userId);
  });

  const instructionHistory = Effect.fn("Configuration.instructionHistory")(function* (
    member: MemberAccess.Member,
    resourceId: Resource.ResourceId,
  ) {
    const resource = yield* visibleResource(member, resourceId);
    if (!Resource.ResourceSpec.guards.Instructions(resource.spec)) {
      return yield* new Session.InvalidRequest({ message: `Resource ${resourceId} is not instructions` });
    }
    const entries = yield* resources.instructionVersions({ organizationId: member.membership.id, resourceId });
    return { resourceId, entries } satisfies Resource.InstructionHistory;
  });

  const rollbackInstruction = Effect.fn("Configuration.rollbackInstruction")(function* (
    member: MemberAccess.Member,
    resourceId: Resource.ResourceId,
    request: Resource.RollbackInstruction,
  ) {
    const resource = yield* changeableResource(member, resourceId);
    if (!Resource.ResourceSpec.guards.Instructions(resource.spec)) {
      return yield* new Session.InvalidRequest({ message: `Resource ${resourceId} is not instructions` });
    }
    const organizationId = member.membership.id;
    yield* transactions.run(
      Effect.gen(function* () {
        if (!(yield* resources.lock({ organizationId, resourceId }))) {
          return yield* new Resource.ResourceNotFound({ resourceId });
        }
        const found = yield* resources.findInstructionVersion({
          organizationId,
          resourceId,
          version: request.version,
        });
        if (Option.isNone(found)) {
          return yield* new Resource.InstructionVersionNotFound({ resourceId, version: request.version });
        }
        const target = found.value;
        yield* resources.update({
          organizationId,
          resourceId,
          name: target.name,
          description: target.description,
          spec: Resource.ResourceSpec.cases.Instructions.make({ content: target.content, order: target.order }),
        });
        yield* recordInstructionVersion(
          organizationId,
          resourceId,
          target,
          member.userId,
          nonEmptyMessage(request.message) ?? `Rolled back to v${request.version}`,
        );
      }),
    );
    return yield* getResource(organizationId, resourceId);
  });

  const removeResourceAs = Effect.fn("Configuration.removeResourceAs")(function* (
    member: MemberAccess.Member,
    resourceId: Resource.ResourceId,
  ) {
    yield* changeableResource(member, resourceId);
    yield* removeResource(member.membership.id, resourceId);
  });

  // Bundles: only owners and admins change them.

  const listBundles = Effect.fn("Configuration.listBundles")(function* (organizationId: Session.OrganizationId) {
    return yield* bundles.list(organizationId);
  });

  const getBundle = Effect.fn("Configuration.getBundle")(function* (
    organizationId: Session.OrganizationId,
    bundleId: Bundle.BundleId,
  ) {
    const found = (yield* listBundles(organizationId)).find((bundle) => bundle.id === bundleId);
    if (found === undefined) {
      return yield* new Bundle.BundleNotFound({ bundleId });
    }
    return found;
  });

  /**
   * Checks that every item exists and that the items close no cycle through `bundleId`, then stores them in place of
   * the bundle's items.
   */
  const writeItems = Effect.fn("Configuration.writeItems")(function* (
    organizationId: Session.OrganizationId,
    bundleId: Bundle.BundleId,
    items: ReadonlyArray<Bundle.Item>,
  ) {
    const [all, sharedIds] = yield* Effect.all([listBundles(organizationId), resources.sharedIds(organizationId)]);
    const shared = new Set(sharedIds);
    const graph = new Map<Bundle.BundleId, ReadonlyArray<Bundle.Item>>(
      all.map((bundle) => [bundle.id, bundle.items] as const),
    );
    graph.set(bundleId, items);
    for (const item of items) {
      yield* Bundle.Item.match(item, {
        Resource: ({ resourceId }) =>
          shared.has(resourceId) ? Effect.void : Effect.fail(new Resource.ResourceNotFound({ resourceId })),
        Bundle: ({ bundleId }) =>
          graph.has(bundleId) ? Effect.void : Effect.fail(new Bundle.BundleNotFound({ bundleId })),
        Tag: () => Effect.void,
      });
    }
    const cycle = findCycle(bundleId, graph);
    if (Option.isSome(cycle)) {
      return yield* new Bundle.BundleCycle({ path: cycle.value });
    }
    yield* bundles.replaceItems({ organizationId, bundleId, items });
  });

  const createBundle = Effect.fn("Configuration.createBundle")(function* (
    membership: Session.Membership,
    request: Bundle.CreateBundle,
  ) {
    yield* MemberAccess.requireManager({ membership }, "Only owners and admins change bundles");
    const organizationId = membership.id;
    yield* transactions.run(
      Effect.gen(function* () {
        const inserted = yield* bundles.insert({
          organizationId,
          bundleId: request.id,
          name: request.name,
          description: request.description,
        });
        if (!inserted) {
          return yield* new Bundle.BundleIdTaken({ bundleId: request.id });
        }
        yield* writeItems(organizationId, request.id, request.items);
      }),
    );
    // Inserted just now.
    return yield* getBundle(organizationId, request.id).pipe(Effect.catchTag("BundleNotFound", Effect.die));
  });

  const updateBundle = Effect.fn("Configuration.updateBundle")(function* (
    membership: Session.Membership,
    bundleId: Bundle.BundleId,
    request: Bundle.UpdateBundle,
  ) {
    yield* MemberAccess.requireManager({ membership }, "Only owners and admins change bundles");
    const organizationId = membership.id;
    yield* transactions.run(
      Effect.gen(function* () {
        const updated = yield* bundles.update({
          organizationId,
          bundleId,
          name: request.name,
          description: request.description,
        });
        if (!updated) {
          return yield* new Bundle.BundleNotFound({ bundleId });
        }
        yield* writeItems(organizationId, bundleId, request.items);
      }),
    );
    return yield* getBundle(organizationId, bundleId);
  });

  /** Deletes the bundle; rules it leaves without targets go too. */
  const removeBundle = Effect.fn("Configuration.removeBundle")(function* (
    membership: Session.Membership,
    bundleId: Bundle.BundleId,
  ) {
    yield* MemberAccess.requireManager({ membership }, "Only owners and admins change bundles");
    const organizationId = membership.id;
    const deleted = yield* transactions.run(
      Effect.tap(bundles.delete({ organizationId, bundleId }), () => rules.deleteEmptyIn(organizationId)),
    );
    if (!deleted) {
      return yield* new Bundle.BundleNotFound({ bundleId });
    }
  });

  const checkActingFor = Effect.fn("Configuration.checkActingFor")(function* (
    membership: Session.Membership,
    callerId: Session.UserId,
    userId: Session.UserId,
  ) {
    if (userId === callerId) {
      return;
    }
    if (!MemberAccess.isManager(membership)) {
      return yield* new Session.Forbidden({ message: "Only owners and admins act for other members" });
    }
    if (Option.isNone(yield* organizations.member(membership.id, userId))) {
      return yield* new Organization.MemberNotFound({ memberId: userId });
    }
  });

  // Rules: org, team and user rules in batches of targets. Permissions depend on a rule's owner, so every change
  // checks them here.

  // Expiry follows the `Clock`, as approvals do, not the database's time.
  const unexpired = Effect.fn("Configuration.unexpired")(function* (stored: ReadonlyArray<SelectionEngine.StoredRule>) {
    const now = yield* DateTime.now;
    return stored.filter((rule) => !Rule.isExpired(rule, now));
  });

  const listRules = Effect.fn("Configuration.listRules")(function* (
    organizationId: Session.OrganizationId,
    userId: Session.UserId,
  ) {
    return yield* unexpired(yield* rules.list({ organizationId, userId }));
  });

  const listPeopleRules = Effect.fn("Configuration.listPeopleRules")(function* (membership: Session.Membership) {
    if (!MemberAccess.isManager(membership)) {
      return yield* new Session.Forbidden({ message: "Only owners and admins see everyone's rules" });
    }
    return yield* unexpired(yield* rules.listPeople(membership.id));
  });

  /**
   * Checks that `callerId` may create the rule `request` describes, and answers what it holds. `defaultOwner` is whose
   * a user rule is when `request.userId` is absent.
   */
  const prepareRule = Effect.fn("Configuration.prepareRule")(function* (
    membership: Session.Membership,
    callerId: Session.UserId,
    request: Rule.CreateRule,
    defaultOwner: Session.UserId,
  ) {
    const organizationId = membership.id;
    const ruleOwner = request.owner;
    if (isOrgWide(ruleOwner) && !MemberAccess.isManager(membership)) {
      return yield* new Session.Forbidden({ message: "Only owners and admins change org and team rules" });
    }
    if (request.mode !== "default" && (!isOrgWide(ruleOwner) || (request.on ?? []).length === 0)) {
      return yield* new Session.InvalidRequest({
        message: "Only org and team rules that turn something on have a cascade mode; use default",
      });
    }
    if (isOrgWide(ruleOwner) && request.userId !== undefined && request.userId !== callerId) {
      return yield* new Session.InvalidRequest({ message: "Org and team rules belong to no one member" });
    }
    const owner = isOrgWide(ruleOwner) ? null : (request.userId ?? defaultOwner);
    if (owner !== null && owner !== callerId) {
      yield* checkActingFor(membership, callerId, owner);
    }
    if (
      Rule.Owner.guards.Team(ruleOwner) &&
      Option.isNone(yield* organizations.team(organizationId, ruleOwner.teamId))
    ) {
      return yield* new Team.TeamNotFound({ teamId: ruleOwner.teamId });
    }
    const conditions = Rule.conditionsOf(request.when ?? {});
    const given = Rule.listsOf(request);
    const targets: Rule.TargetLists = {
      on: uniqueTargets(given.on),
      offer: uniqueTargets(given.offer),
      off: uniqueTargets(given.off),
    };
    const count = Rule.targetCount(targets);
    if (count === 0) {
      return yield* new Session.InvalidRequest({
        message: "A rule turns on, offers or turns off at least one resource, bundle or tag",
      });
    }
    if (count > 500) {
      return yield* new Session.InvalidRequest({ message: "A rule has at most 500 targets" });
    }
    const repeated = Rule.repeatedTarget(targets);
    if (repeated !== undefined) {
      return yield* new Session.InvalidRequest({
        message: `${targetLabel(repeated)} is in more than one list of the rule; a rule turns a target on, offers it or turns it off`,
      });
    }
    const expiresAt = request.expiresAt ?? null;
    if (expiresAt !== null && DateTime.isLessThanOrEqualTo(expiresAt, yield* DateTime.now)) {
      return yield* new Session.InvalidRequest({ message: "A rule's expiry must lie in the future" });
    }
    const tightenings = Object.entries(request.tighten ?? {}).flatMap(([resourceId, policy]) => {
      const normalized = Rule.normalizeTightening(policy);
      return Rule.isNoTightening(normalized) ? [] : [[resourceId, normalized] as const];
    });
    const tightenable = tightenableIn(targets);
    for (const [resourceId] of tightenings) {
      if (!tightenable.has(resourceId)) {
        return yield* new Session.InvalidRequest({
          message: `A rule tightens the policy only of MCP servers it turns on or offers; ${resourceId} is not one of them`,
        });
      }
    }
    for (const { target } of Rule.targetsOf(targets)) {
      yield* Bundle.Item.match(target, {
        Resource: ({ resourceId, connection }) =>
          Effect.gen(function* () {
            const resource = yield* getResource(organizationId, resourceId);
            if (resource.ownerId !== null && resource.ownerId !== owner) {
              // Someone who cannot see the resource learns nothing of it.
              if (!MemberAccess.visibleTo(resource, callerId, MemberAccess.isManager(membership))) {
                return yield* new Resource.ResourceNotFound({ resourceId });
              }
              const whose = resource.ownerId === callerId ? "your" : "another member's";
              return yield* new Session.InvalidRequest({
                message:
                  `${resourceId} is ${whose} personal resource: org and team rules name only the organization's ` +
                  "resources, and a person's rule also that person's own",
              });
            }
            if (connection !== undefined && !Resource.ResourceSpec.guards.McpServer(resource.spec)) {
              return yield* new Session.InvalidRequest({ message: "Only an MCP server is used with a connection" });
            }
            if (
              tightenings.some(([id]) => id === resourceId) &&
              !Resource.ResourceSpec.guards.McpServer(resource.spec)
            ) {
              return yield* new Session.InvalidRequest({ message: "Only an MCP server has a tool policy to tighten" });
            }
          }),
        Bundle: ({ bundleId }) => Effect.asVoid(getBundle(organizationId, bundleId)),
        Tag: () => Effect.void,
      });
    }
    const tighten: Rule.Tightenings = Object.fromEntries(tightenings);
    return {
      columns: {
        owner: ruleOwner,
        userId: owner,
        conditions,
        mode: request.mode,
        tighten,
        expiresAt,
      },
      targets,
    };
  });

  const getRule = Effect.fn("Configuration.getRule")(function* (
    organizationId: Session.OrganizationId,
    ruleId: Rule.RuleId,
  ) {
    const found = yield* rules.find({ organizationId, ruleId });
    if (Option.isNone(found)) {
      return yield* Effect.die(`Rule ${ruleId} vanished after it was written`);
    }
    const { seq: _seq, ...rule } = found.value;
    return rule;
  });

  const createRule = Effect.fn("Configuration.createRule")(function* (
    membership: Session.Membership,
    userId: Session.UserId,
    request: Rule.CreateRule,
  ) {
    const organizationId = membership.id;
    const { columns, targets } = yield* prepareRule(membership, userId, request, userId);
    const id = yield* RandomId.make("rul_").pipe(Effect.provideService(SecureRandom.SecureRandom, random));
    return yield* transactions.run(
      Effect.gen(function* () {
        const ruleId = yield* rules.upsert({ id, organizationId, ...columns });
        if (ruleId === id) {
          yield* rules.replaceTargets({ organizationId, ruleId, targets });
          return yield* getRule(organizationId, ruleId);
        }
        // Joining the rule that has this scope: each target goes to its list here, out of another one of the rule.
        const current = yield* getRule(organizationId, ruleId);
        const merged = putInLists(current, targets);
        yield* rules.replaceTargets({ organizationId, ruleId, targets: merged });
        const kept = keptTightenings(current.tighten, merged);
        if (Object.keys(kept).length !== Object.keys(current.tighten).length) {
          yield* rules.update({ organizationId, ruleId, ...columns, tighten: kept }).pipe(
            // Its own scope, unchanged.
            Effect.catchTag("RuleScopeTaken", Effect.die),
          );
        }
        return yield* getRule(organizationId, ruleId);
      }),
    );
  });

  /** The rule, if the user may delete it: their own, or for managers an org or team rule or a member's user rule. */
  const removable = Effect.fn("Configuration.removable")(function* (
    membership: Session.Membership,
    userId: Session.UserId,
    ruleId: Rule.RuleId,
  ) {
    const found = yield* rules.find({ organizationId: membership.id, ruleId });
    if (Option.isNone(found)) {
      return yield* new Rule.RuleNotFound({ ruleId });
    }
    const rule = found.value;
    // Another member's rules are for managers only.
    const othersRule = rule.userId !== null && rule.userId !== userId;
    if (othersRule && !MemberAccess.isManager(membership)) {
      return yield* new Rule.RuleNotFound({ ruleId });
    }
    if (rule.userId === null && !MemberAccess.isManager(membership)) {
      return yield* new Session.Forbidden({ message: "Only owners and admins change org and team rules" });
    }
    return rule;
  });

  const updateRule = Effect.fn("Configuration.updateRule")(function* (
    membership: Session.Membership,
    userId: Session.UserId,
    ruleId: Rule.RuleId,
    request: Rule.UpdateRule,
  ) {
    const organizationId = membership.id;
    const current = yield* removable(membership, userId, ruleId);
    const { columns, targets } = yield* prepareRule(membership, userId, request, current.userId ?? userId);
    yield* transactions
      .run(
        Effect.andThen(
          rules.update({ organizationId, ruleId, ...columns }),
          rules.replaceTargets({ organizationId, ruleId, targets }),
        ),
      )
      .pipe(
        Effect.catchTag("RuleScopeTaken", ({ twinId }) =>
          Effect.fail(
            new Session.InvalidRequest({
              message: `${twinId === null ? "Another rule" : `Rule ${twinId}`} already has this owner, these conditions and mode; add the targets to it`,
            }),
          ),
        ),
      );
    return yield* getRule(organizationId, ruleId);
  });

  const editRule = Effect.fn("Configuration.editRule")(function* (
    membership: Session.Membership,
    userId: Session.UserId,
    ruleId: Rule.RuleId,
    edit: Rule.EditRule,
  ) {
    // The rule's row lock, held until its targets are written, so concurrent edits each see the other's targets.
    yield* rules.lock({ organizationId: membership.id, ruleId });
    const current = yield* removable(membership, userId, ruleId);
    const removed = edit.removeTargets ?? [];
    const put = putInLists(current, Rule.listsOf(edit));
    const kept = (list: ReadonlyArray<Bundle.Item>) =>
      list.filter((target) => !removed.some((gone) => Rule.sameTarget(gone, target)));
    const targets: Rule.TargetLists = { on: kept(put.on), offer: kept(put.offer), off: kept(put.off) };
    if (Rule.targetCount(targets) === 0) {
      yield* rules.delete(ruleId);
      return null;
    }
    return yield* updateRule(membership, userId, ruleId, {
      owner: current.owner,
      when: edit.when ?? current.when,
      ...targets,
      mode: current.mode,
      tighten: keptTightenings({ ...current.tighten, ...edit.tighten }, targets),
      expiresAt: current.expiresAt,
    });
  }, transactions.run);

  const setState = Effect.fn("Configuration.setState")(function* (
    membership: Session.Membership,
    userId: Session.UserId,
    request: Selection.SetState,
  ) {
    const { owner, action, targets } = request;
    const list = Rule.listOf[action];
    const when = Rule.conditionsOf(request.when ?? {});
    const expiresAt = request.expiresAt ?? null;
    const orgWide = isOrgWide(owner);
    const mode = action === "add" && orgWide ? (request.mode ?? "default") : "default";
    // Turning a server off with no connection named turns it off with every one: its additions with one go too.
    const covers = (ruleTarget: Bundle.Item, target: Bundle.Item, ruleAction: Rule.Action) =>
      Rule.sameTarget(ruleTarget, target) ||
      (action === "remove" &&
        ruleAction === "add" &&
        Bundle.Item.guards.Resource(target) &&
        target.connection === undefined &&
        Bundle.Item.guards.Resource(ruleTarget) &&
        ruleTarget.resourceId === target.resourceId);
    const lasting =
      expiresAt !== null
        ? []
        : (yield* listRules(membership.id, userId)).filter(
            (rule) =>
              rule.expiresAt === null &&
              Rule.sameOwner(rule.owner, owner) &&
              Rule.sameConditions(rule.when, when) &&
              (orgWide ? rule.userId === null : rule.userId === userId),
          );
    const changed: Array<Rule.RuleId> = [];
    const undone = new Set<Bundle.Item>();
    for (const rule of lasting) {
      // What the rule does otherwise: its other lists, and every list of a rule of another mode.
      const gone = Rule.targetsOf(rule).flatMap(({ list: ruleList, target: ruleTarget }) => {
        if (rule.mode === mode && ruleList === list) {
          return [];
        }
        const ruleAction = Rule.actionOf[ruleList];
        const hit = targets.some((target) => {
          const covered = covers(ruleTarget, target, ruleAction);
          if (covered && ruleAction !== action) {
            undone.add(target);
          }
          return covered;
        });
        return hit ? [ruleTarget] : [];
      });
      if (gone.length > 0) {
        yield* editRule(membership, userId, rule.id, { removeTargets: gone }).pipe(
          // Listed just now, as the caller's own or one they manage.
          Effect.catchTag("RuleNotFound", Effect.die),
        );
        changed.push(rule.id);
      }
    }
    const at = request.at;
    const selection = at === undefined ? undefined : yield* explain(membership, userId, at);
    const needed = targets.filter((target) => {
      if (selection === undefined || !Bundle.Item.guards.Resource(target)) {
        // Turning off what these conditions themselves turned on is done; a broader rule's addition still applies.
        return action !== "remove" || !undone.has(target);
      }
      return stateIn(selection, target) !== action;
    });
    if (needed.length === 0) {
      const done: Selection.StateSet = { rule: null, changed };
      return done;
    }
    const rule = yield* createRule(membership, userId, {
      owner,
      when,
      [list]: needed,
      mode,
      expiresAt,
    });
    const done: Selection.StateSet = { rule: rule.id, changed };
    return done;
  }, transactions.run);

  const removeRule = Effect.fn("Configuration.removeRule")(function* (
    membership: Session.Membership,
    userId: Session.UserId,
    ruleId: Rule.RuleId,
  ) {
    yield* removable(membership, userId, ruleId);
    yield* rules.delete(ruleId);
  });

  const forgetMember = Effect.fn("Configuration.forgetMember")(function* (
    organizationId: Session.OrganizationId,
    userId: Session.UserId,
  ) {
    yield* clients.removeAllIn(userId, organizationId);
    yield* rules.deleteOwnedBy({ organizationId, userId });
    yield* resources.deleteOwnedBy({ organizationId, userId });
    yield* rules.deleteEmptyIn(organizationId);
  }, transactions.run);

  const removeTeam = Effect.fn("Configuration.removeTeam")(function* (
    organizationId: Session.OrganizationId,
    teamId: Team.TeamId,
  ) {
    if (!(yield* authStore.deleteTeam({ organizationId, teamId }))) {
      return yield* new Team.TeamNotFound({ teamId });
    }
  }, transactions.run);

  // Sharing

  const shareResource = Effect.fn("Configuration.shareResource")(function* (
    membership: Session.Membership,
    userId: Session.UserId,
    resourceId: Resource.ResourceId,
    share: Resource.ShareResource,
  ) {
    const organizationId = membership.id;
    const resource = yield* getResource(organizationId, resourceId);
    if (!MemberAccess.visibleTo(resource, userId, MemberAccess.isManager(membership))) {
      return yield* new Resource.ResourceNotFound({ resourceId });
    }
    const targets = [Bundle.Item.cases.Resource.make({ resourceId })];
    if (Resource.ShareResource.guards.Me(share)) {
      if (resource.ownerId !== userId) {
        return yield* new Session.Forbidden({ message: "Only a personal resource's owner keeps it for themselves" });
      }
      const when = yield* decodeConditions(share.when ?? {}).pipe(
        Effect.mapError((error) => new Session.InvalidRequest({ message: formatIssue(error.issue) })),
      );
      yield* resources.finishDraft({ organizationId, resourceId });
      yield* setState(membership, userId, {
        owner: Rule.Owner.cases.User.make({}),
        when,
        action: "add",
        targets,
      }).pipe(Effect.catchTags({ ...impossibleRuleErrors, ClientNotFound: Effect.die }));
      return yield* getResource(organizationId, resourceId);
    }
    if (!MemberAccess.isManager(membership)) {
      return yield* new Session.Forbidden({ message: "Only owners and admins share resources with teams or everyone" });
    }
    const owner = Resource.ShareResource.guards.Team(share)
      ? Rule.Owner.cases.Team.make({ teamId: share.teamId })
      : Rule.Owner.cases.Org.make({});
    if (Rule.Owner.guards.Team(owner) && Option.isNone(yield* organizations.team(organizationId, owner.teamId))) {
      return yield* new Team.TeamNotFound({ teamId: owner.teamId });
    }
    yield* resources.share({ organizationId, resourceId });
    // The mode is part of what a rule is: a resource shared with another mode moves to that mode's rule.
    yield* setState(membership, userId, { owner, action: "add", targets, mode: share.mode }).pipe(
      Effect.catchTags({ ...impossibleRuleErrors, ClientNotFound: Effect.die }),
    );
    return yield* getResource(organizationId, resourceId);
  }, transactions.run);

  // Selection

  const resolve = Effect.fn("Configuration.resolve")(function* (
    organizationId: Session.OrganizationId,
    userId: Session.UserId,
    client: Clients.Settings | null,
    context: Selection.Context,
    tags: ReadonlyArray<ContextTag.ContextTag>,
    grants: ReadonlyArray<SelectionEngine.Grant> = [],
  ) {
    const [all, allBundles, applying, teams] = yield* Effect.all(
      [
        listResources(organizationId),
        listBundles(organizationId),
        listRules(organizationId, userId),
        organizations.teamsOf(organizationId, userId),
      ],
      { concurrency: "unbounded" },
    );
    return SelectionEngine.resolve({
      resources: all.filter((resource) => MemberAccess.servedTo(resource, userId)),
      bundles: allBundles,
      rules: applying,
      teams: SelectionEngine.orderTeams(teams),
      client: client === null ? null : { id: client.id, slug: client.slug, name: client.name },
      context,
      tags,
      now: yield* DateTime.now,
      grants,
    });
  });

  // Annotated because `setState` reads selections through it while `resolve` reads the rules: inferred, the types
  // would form a cycle.
  const explain: Configuration["Service"]["explain"] = Effect.fn("Configuration.explain")(function* (
    membership: Session.Membership,
    callerId: Session.UserId,
    request: Selection.ExplainRequest,
  ) {
    const userId = request.userId ?? callerId;
    yield* checkActingFor(membership, callerId, userId);
    const client = request.clientId === null ? null : yield* clients.get(userId, request.clientId);
    const tags = SelectionEngine.contextTags(client, null, request.tags ?? []);
    return yield* resolve(membership.id, userId, client, request.context, tags);
  });

  const knownContextTags = Effect.fn("Configuration.knownContextTags")(function* (
    membership: Session.Membership,
    userId: Session.UserId,
  ) {
    const people = MemberAccess.isManager(membership)
      ? (yield* authStore.members(membership.id)).map((member) => member.user.id)
      : [userId];
    const [clientTags, contextTags] = yield* Effect.all([clientStore.tagsOf(people), contextStore.tagsOf(people)]);
    const found: ReadonlyArray<readonly [ReadonlyArray<string>, ContextTag.Source]> = [
      ...clientTags.map((row) => [ContextTag.ofClient(row), "client"] as const),
      ...contextTags.map((row) => [row.tags, "request"] as const),
      ...contextTags.flatMap((row) => (row.harness === null ? [] : [[[`harness:${row.harness}`], "harness"] as const])),
    ];
    const known = new Map<string, ContextTag.Source>();
    for (const tag of Harness.known.map(ContextTag.harness)) {
      known.set(tag, "harness");
    }
    for (const [tags, source] of found) {
      for (const tag of tags) {
        if (Resource.isTag(tag) && !known.has(tag)) {
          known.set(tag, source);
        }
      }
    }
    return [...known]
      .map(([tag, source]): ContextTag.KnownTag => ({ tag, source }))
      .toSorted(Order.mapInput(Order.String, (known) => known.tag));
  });

  // Every change is announced once it is committed, so MCP connections list again (see `McpChanges`).
  const configChanged = (organizationId: Session.OrganizationId) =>
    events.publish(EventBus.Event.cases.ConfigChanged.make({ organizationId }));
  const selectionChanged = (organizationId: Session.OrganizationId, userId: Session.UserId | null) =>
    events.publish(EventBus.Event.cases.SelectionChanged.make({ organizationId, userId }));

  return Configuration.of({
    listResources,
    getResource,
    visibleResources,
    visibleResource,
    changeableResource,
    createResourceAs: announcing(createResourceAs, (member) => configChanged(member.membership.id)),
    updateResourceAs: announcing(updateResourceAs, (member) => configChanged(member.membership.id)),
    removeResourceAs: announcing(removeResourceAs, (member) => configChanged(member.membership.id)),
    instructionHistory,
    rollbackInstruction: announcing(rollbackInstruction, (member) => configChanged(member.membership.id)),
    shareResource: announcing(shareResource, (membership) =>
      Effect.andThen(configChanged(membership.id), selectionChanged(membership.id, null)),
    ),
    listBundles,
    createBundle: announcing(createBundle, (membership) => configChanged(membership.id)),
    updateBundle: announcing(updateBundle, (membership) => configChanged(membership.id)),
    removeBundle: announcing(removeBundle, (membership) => configChanged(membership.id)),
    listRules,
    listPeopleRules,
    createRule: announcing(createRule, (membership, userId, request) =>
      selectionChanged(membership.id, isOrgWide(request.owner) ? null : (request.userId ?? userId)),
    ),
    // The rule may have moved between owners, so everyone in the organization lists again.
    updateRule: announcing(updateRule, (membership) => selectionChanged(membership.id, null)),
    // The rule is gone; it may have been an org or team rule, so everyone in the organization lists again.
    removeRule: announcing(removeRule, (membership) => selectionChanged(membership.id, null)),
    editRule: announcing(editRule, (membership) => selectionChanged(membership.id, null)),
    setState: announcing(setState, (membership, userId, request) =>
      selectionChanged(membership.id, isOrgWide(request.owner) ? null : userId),
    ),
    forgetMember: announcing(forgetMember, (organizationId) =>
      Effect.andThen(configChanged(organizationId), selectionChanged(organizationId, null)),
    ),
    // Team rules reach members through their teams: everyone in the organization lists again.
    removeTeam: announcing(removeTeam, (organizationId) => selectionChanged(organizationId, null)),
    checkActingFor,
    resolve,
    explain,
    knownContextTags,
  });
});

export const ConfigurationLive: Layer.Layer<
  Configuration,
  never,
  | ResourceStore
  | BundleStore
  | RuleStore
  | AuthStore
  | ClientStore
  | McpContextStore
  | SkillSourceStore
  | Transactions.Transactions
  | Clients.Clients
  | Organizations.Organizations
  | EventBus.EventBus
> = Layer.effect(Configuration, makeConfiguration()).pipe(Layer.provide(SecureRandom.layerWebCrypto));
