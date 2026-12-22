import * as Bundle from "@agx-hub/domain/Bundle";
import * as ContextSignal from "@agx-hub/domain/ContextSignal";
import * as Harness from "@agx-hub/domain/Harness";
import * as NamedContext from "@agx-hub/domain/NamedContext";
import * as Organization from "@agx-hub/domain/Organization";
import * as Resource from "@agx-hub/domain/Resource";
import * as Rule from "@agx-hub/domain/Rule";
import type * as Selection from "@agx-hub/domain/Selection";
import * as Session from "@agx-hub/domain/Session";
import * as Skill from "@agx-hub/domain/Skill";
import * as Team from "@agx-hub/domain/Team";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Order from "effect/Order";
import * as Schema from "effect/Schema";
import * as SchemaIssue from "effect/SchemaIssue";
import { AuthStore } from "./AuthStore.ts";
import { BundleStore } from "./BundleStore.ts";
import * as Clients from "./Clients.ts";
import { ClientStore } from "./ClientStore.ts";
import { Configuration } from "./Configuration.ts";
import { ContextStore } from "./ContextStore.ts";
import * as EventBus from "./EventBus.ts";
import { McpContextStore } from "./McpContextStore.ts";
import { MemoryStore } from "./memory/MemoryStore.ts";
import * as MemberAccess from "./MemberAccess.ts";
import * as Organizations from "./Organizations.ts";
import * as RandomId from "./RandomId.ts";
import { ResourceStore } from "./ResourceStore.ts";
import type { InstructionSnapshot } from "./ResourceStore.ts";
import { RuleStore } from "./RuleStore.ts";
import * as SelectionEngine from "./SelectionEngine.ts";
import { SkillSourceStore } from "./SkillSourceStore.ts";
import * as Transactions from "./Transactions.ts";

/** Rule failures sharing cannot run into: it names an existing resource, a checked team, and the caller themselves. */
const impossibleRuleErrors = {
  InvalidRequest: Effect.die,
  MemberNotFound: Effect.die,
  BundleNotFound: Effect.die,
  NamedContextNotFound: Effect.die,
} as const;

const formatIssue = SchemaIssue.makeFormatterDefault();
const decodeConditions = Schema.decodeEffect(Rule.Conditions);
const decodeContextId = Schema.decodeEffect(NamedContext.ContextId);
const isSourceId = Schema.is(Skill.SkillSourceId);

const announcing =
  <Args extends ReadonlyArray<unknown>, A, E>(
    run: (...args: Args) => Effect.Effect<A, E>,
    announce: (...args: Args) => Effect.Effect<void>,
  ) =>
  (...args: Args): Effect.Effect<A, E> =>
    Effect.tap(run(...args), () => announce(...args));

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

const uniqueTargets = (targets: ReadonlyArray<Bundle.Item>): ReadonlyArray<Bundle.Item> =>
  targets.filter((target, index) => targets.findIndex((other) => Rule.sameTarget(other, target)) === index);

const targetLabel = (target: Bundle.Item): string =>
  Bundle.Item.match(target, {
    Resource: ({ resourceId, connection }) =>
      connection === undefined ? resourceId : `${resourceId} with connection ${connection}`,
    Bundle: ({ bundleId }) => `Bundle ${bundleId}`,
    Label: ({ label }) => `Label ${label}`,
  });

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

const isOrgWide: (owner: Rule.Owner) => boolean = Rule.Owner.isAnyOf(["Org", "Team"]);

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

const defaultQuickRuleName = (
  contextName: string | null,
  when: Rule.Conditions,
  kind: Rule.RuleKind,
  targets: ReadonlyArray<Bundle.Item>,
): string => {
  if (kind === "grant") {
    const first = targets[0];
    const what = first === undefined ? "resource" : targetLabel(first);
    return `Access: ${what}`.slice(0, 200);
  }
  const where =
    contextName !== null
      ? contextName
      : NamedContext.isEmptyClause(when)
        ? "Global"
        : SelectionEngine.conditionsLabel(when);
  return `Quick toggles · ${where}`.slice(0, 200);
};

export const makeConfiguration = Effect.fn("makeConfiguration")(function* () {
  const resources = yield* ResourceStore;
  const bundles = yield* BundleStore;
  const contexts = yield* ContextStore;
  const memories = yield* MemoryStore;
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

  // Resources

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
          labels: request.labels ?? [],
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
          labels: request.labels ?? current.labels,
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

  const requireSourceVisible = Effect.fn("Configuration.requireSourceVisible")(function* (
    member: MemberAccess.Member,
    spec: Resource.ResourceSpec,
  ) {
    if (!Resource.ResourceSpec.guards.Skill(spec) || MemberAccess.isManager(member.membership)) {
      return;
    }
    const sourceId = spec.sourceId;
    const source =
      sourceId !== null && isSourceId(sourceId)
        ? yield* sourceStore.find({ organizationId: member.membership.id, sourceId })
        : Option.none();
    const owner = Option.match(source, { onNone: () => null, onSome: (row) => row.owner_user_id });
    if (owner !== null && owner !== member.userId) {
      return yield* new Session.Forbidden({ message: `There is no skill source ${spec.sourceId} you can use` });
    }
  });

  /** An organization's memory is one switch, and nobody's own: what it turns on is private to each person anyway. */
  const requireOneMemory = Effect.fn("Configuration.requireOneMemory")(function* (
    organizationId: Session.OrganizationId,
    personal: boolean,
  ) {
    if (personal) {
      return yield* new Session.Forbidden({
        message:
          "The memory resource is the organization's: an owner or admin adds it, and each person turns it on for themselves",
      });
    }
    const existing = (yield* listResources(organizationId)).find((resource) =>
      Resource.ResourceSpec.guards.Memory(resource.spec),
    );
    if (existing !== undefined) {
      return yield* new Resource.MemoryResourceExists({ resourceId: existing.id });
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
    if (Resource.ResourceSpec.guards.Memory(request.spec)) {
      yield* requireOneMemory(member.membership.id, personal);
    }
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

  // Bundles (org-wide or personal)

  const listBundles = Effect.fn("Configuration.listBundles")(function* (organizationId: Session.OrganizationId) {
    return yield* bundles.list(organizationId);
  });

  const visibleBundles = Effect.fn("Configuration.visibleBundles")(function* (member: MemberAccess.Member) {
    const all = yield* listBundles(member.membership.id);
    const manages = MemberAccess.isManager(member.membership);
    return all.filter((bundle) => bundle.ownerId === null || bundle.ownerId === member.userId || manages);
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

  const writeItems = Effect.fn("Configuration.writeItems")(function* (
    organizationId: Session.OrganizationId,
    bundleId: Bundle.BundleId,
    ownerId: Session.UserId | null,
    items: ReadonlyArray<Bundle.Item>,
  ) {
    const [allBundles, allResources] = yield* Effect.all([listBundles(organizationId), listResources(organizationId)]);
    const allowedResources = new Set(
      allResources
        .filter((resource) => resource.ownerId === null || (ownerId !== null && resource.ownerId === ownerId))
        .map((resource) => resource.id),
    );
    const allowedBundles = new Map<Bundle.BundleId, ReadonlyArray<Bundle.Item>>(
      allBundles
        .filter((bundle) => bundle.ownerId === null || (ownerId !== null && bundle.ownerId === ownerId))
        .map((bundle) => [bundle.id, bundle.items] as const),
    );
    allowedBundles.set(bundleId, items);
    for (const item of items) {
      yield* Bundle.Item.match(item, {
        Resource: ({ resourceId }) =>
          allowedResources.has(resourceId) ? Effect.void : Effect.fail(new Resource.ResourceNotFound({ resourceId })),
        Bundle: ({ bundleId: childId }) =>
          allowedBundles.has(childId) ? Effect.void : Effect.fail(new Bundle.BundleNotFound({ bundleId: childId })),
        Label: () => Effect.void,
      });
    }
    const cycle = findCycle(bundleId, allowedBundles);
    if (Option.isSome(cycle)) {
      return yield* new Bundle.BundleCycle({ path: cycle.value });
    }
    yield* bundles.replaceItems({ organizationId, bundleId, items });
  });

  const createBundle = Effect.fn("Configuration.createBundle")(function* (
    member: MemberAccess.Member,
    request: Bundle.CreateBundle,
  ) {
    const personal = request.personal === true;
    if (!personal) {
      yield* MemberAccess.requireManager(member, "Only owners and admins create organization bundles");
    }
    const organizationId = member.membership.id;
    const ownerId = personal ? member.userId : null;
    yield* transactions.run(
      Effect.gen(function* () {
        const inserted = yield* bundles.insert({
          organizationId,
          bundleId: request.id,
          name: request.name,
          description: request.description,
          ownerId,
        });
        if (!inserted) {
          return yield* new Bundle.BundleIdTaken({ bundleId: request.id });
        }
        yield* writeItems(organizationId, request.id, ownerId, request.items);
      }),
    );
    return yield* getBundle(organizationId, request.id).pipe(Effect.catchTag("BundleNotFound", Effect.die));
  });

  const updateBundle = Effect.fn("Configuration.updateBundle")(function* (
    member: MemberAccess.Member,
    bundleId: Bundle.BundleId,
    request: Bundle.UpdateBundle,
  ) {
    const organizationId = member.membership.id;
    const existing = yield* getBundle(organizationId, bundleId);
    const manages = MemberAccess.isManager(member.membership);
    if (existing.ownerId === null && !manages) {
      return yield* new Session.Forbidden({ message: "Only owners and admins change organization bundles" });
    }
    if (existing.ownerId !== null && existing.ownerId !== member.userId && !manages) {
      return yield* new Bundle.BundleNotFound({ bundleId });
    }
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
        yield* writeItems(organizationId, bundleId, existing.ownerId, request.items);
      }),
    );
    return yield* getBundle(organizationId, bundleId);
  });

  const removeBundle = Effect.fn("Configuration.removeBundle")(function* (
    member: MemberAccess.Member,
    bundleId: Bundle.BundleId,
  ) {
    const organizationId = member.membership.id;
    const existing = yield* getBundle(organizationId, bundleId);
    const manages = MemberAccess.isManager(member.membership);
    if (existing.ownerId === null && !manages) {
      return yield* new Session.Forbidden({ message: "Only owners and admins change organization bundles" });
    }
    if (existing.ownerId !== null && existing.ownerId !== member.userId && !manages) {
      return yield* new Bundle.BundleNotFound({ bundleId });
    }
    const deleted = yield* transactions.run(
      Effect.tap(bundles.delete({ organizationId, bundleId }), () => rules.deleteEmptyIn(organizationId)),
    );
    if (!deleted) {
      return yield* new Bundle.BundleNotFound({ bundleId });
    }
  });

  // Named Contexts (org-wide or personal)

  const listContexts = Effect.fn("Configuration.listContexts")(function* (organizationId: Session.OrganizationId) {
    return yield* contexts.list(organizationId);
  });

  const visibleContexts = Effect.fn("Configuration.visibleContexts")(function* (member: MemberAccess.Member) {
    const all = yield* listContexts(member.membership.id);
    const manages = MemberAccess.isManager(member.membership);
    return all.filter((context) => context.ownerId === null || context.ownerId === member.userId || manages);
  });

  const normalizeClauses = Effect.fn("Configuration.normalizeClauses")(function* (
    raw: ReadonlyArray<NamedContext.MatchClause>,
  ) {
    const normalized = raw.map(NamedContext.clauseOf);
    if (normalized.length === 0) {
      return yield* new Session.InvalidRequest({ message: "A context needs at least one match clause" });
    }
    if (normalized.some(NamedContext.isEmptyClause)) {
      return yield* new Session.InvalidRequest({
        message: "Each match clause needs at least one signal, path, or Git remote; omit context for Global rules",
      });
    }
    return normalized;
  });

  const getContext = Effect.fn("Configuration.getContext")(function* (
    organizationId: Session.OrganizationId,
    contextId: NamedContext.ContextId,
  ) {
    const found = yield* contexts.find({ organizationId, contextId });
    if (Option.isNone(found)) {
      return yield* new NamedContext.NamedContextNotFound({ contextId });
    }
    return found.value;
  });

  const createContext = Effect.fn("Configuration.createContext")(function* (
    member: MemberAccess.Member,
    request: NamedContext.CreateNamedContext,
  ) {
    const personal = request.personal === true;
    if (!personal) {
      yield* MemberAccess.requireManager(member, "Only owners and admins create organization contexts");
    }
    const clauses = yield* normalizeClauses(request.clauses);
    const organizationId = member.membership.id;
    const inserted = yield* contexts.insert({
      organizationId,
      contextId: request.id,
      ownerId: personal ? member.userId : null,
      name: request.name,
      description: request.description,
      clauses,
    });
    if (!inserted) {
      return yield* new NamedContext.NamedContextIdTaken({ contextId: request.id });
    }
    return yield* getContext(organizationId, request.id).pipe(Effect.catchTag("NamedContextNotFound", Effect.die));
  });

  const updateContext = Effect.fn("Configuration.updateContext")(function* (
    member: MemberAccess.Member,
    contextId: NamedContext.ContextId,
    request: NamedContext.UpdateNamedContext,
  ) {
    const organizationId = member.membership.id;
    const existing = yield* getContext(organizationId, contextId);
    const manages = MemberAccess.isManager(member.membership);
    if (existing.ownerId === null && !manages) {
      return yield* new Session.Forbidden({ message: "Only owners and admins change organization contexts" });
    }
    if (existing.ownerId !== null && existing.ownerId !== member.userId && !manages) {
      return yield* new NamedContext.NamedContextNotFound({ contextId });
    }
    const clauses = yield* normalizeClauses(request.clauses);
    const updated = yield* contexts.update({
      organizationId,
      contextId,
      name: request.name,
      description: request.description,
      clauses,
    });
    if (!updated) {
      return yield* new NamedContext.NamedContextNotFound({ contextId });
    }
    return yield* getContext(organizationId, contextId);
  });

  const removeContext = Effect.fn("Configuration.removeContext")(function* (
    member: MemberAccess.Member,
    contextId: NamedContext.ContextId,
  ) {
    const organizationId = member.membership.id;
    const existing = yield* getContext(organizationId, contextId);
    const manages = MemberAccess.isManager(member.membership);
    if (existing.ownerId === null && !manages) {
      return yield* new Session.Forbidden({ message: "Only owners and admins delete organization contexts" });
    }
    if (existing.ownerId !== null && existing.ownerId !== member.userId && !manages) {
      return yield* new NamedContext.NamedContextNotFound({ contextId });
    }
    const refs = yield* contexts.referencingRuleIds({ organizationId, contextId });
    const kept = yield* memories.countInContext(organizationId, contextId);
    if (refs.length > 0 || kept > 0) {
      return yield* new NamedContext.NamedContextInUse({ contextId, ruleIds: refs, memories: kept });
    }
    const deleted = yield* contexts.delete({ organizationId, contextId });
    if (!deleted) {
      return yield* new NamedContext.NamedContextNotFound({ contextId });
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

  // Rules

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
    const contextId = request.contextId ?? null;
    if (contextId !== null) {
      const ctx = yield* getContext(organizationId, contextId);
      if (ctx.ownerId !== null && ctx.ownerId !== owner) {
        if (!MemberAccess.isManager(membership) && ctx.ownerId !== callerId) {
          return yield* new NamedContext.NamedContextNotFound({ contextId });
        }
        return yield* new Session.InvalidRequest({
          message: `Context ${contextId} is personal: org and team rules only reference organization contexts`,
        });
      }
    }
    const conditions = Rule.conditionsOf(request.when ?? {});
    const given = Rule.listsOf(request);
    const targets: Rule.TargetLists = {
      on: uniqueTargets(given.on),
      offer: uniqueTargets(given.offer),
      off: uniqueTargets(given.off),
    };
    const tightenings = Object.entries(request.tighten ?? {}).flatMap(([key, policy]) => {
      const normalized = Rule.normalizeTightening(policy);
      return Rule.isNoTightening(normalized) ? [] : [[key, normalized] as const];
    });
    const count = Rule.targetCount(targets);
    if (count === 0 && tightenings.length === 0) {
      return yield* new Session.InvalidRequest({
        message:
          "A rule must target at least one resource, bundle, or label, or tighten at least one MCP server policy",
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
    for (const [key] of tightenings) {
      if (Rule.isAllTighteningKey(key) || Rule.labelOfTighteningKey(key) !== undefined) {
        continue;
      }
      const resourceId = Resource.ResourceId.make(key);
      const resource = yield* getResource(organizationId, resourceId);
      if (resource.ownerId !== null && resource.ownerId !== owner) {
        if (!MemberAccess.visibleTo(resource, callerId, MemberAccess.isManager(membership))) {
          return yield* new Resource.ResourceNotFound({ resourceId });
        }
        return yield* new Session.InvalidRequest({
          message: `${resourceId} is a personal resource: org and team rules tighten only organization servers`,
        });
      }
      if (!Resource.ResourceSpec.guards.McpServer(resource.spec)) {
        return yield* new Session.InvalidRequest({ message: "Only an MCP server has a tool policy to tighten" });
      }
    }
    for (const { target } of Rule.targetsOf(targets)) {
      yield* Bundle.Item.match(target, {
        Resource: ({ resourceId, connection }) =>
          Effect.gen(function* () {
            const resource = yield* getResource(organizationId, resourceId);
            if (resource.ownerId !== null && resource.ownerId !== owner) {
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
          }),
        Bundle: ({ bundleId }) =>
          Effect.gen(function* () {
            const bundle = yield* getBundle(organizationId, bundleId);
            if (bundle.ownerId !== null && bundle.ownerId !== owner) {
              if (!MemberAccess.isManager(membership) && bundle.ownerId !== callerId) {
                return yield* new Bundle.BundleNotFound({ bundleId });
              }
              return yield* new Session.InvalidRequest({
                message: `Bundle ${bundleId} is personal: org and team rules name only organization bundles`,
              });
            }
          }),
        Label: () => Effect.void,
      });
    }
    const tighten: Rule.Tightenings = Object.fromEntries(tightenings);
    return {
      columns: {
        name: request.name,
        description: request.description ?? "",
        enabled: request.enabled ?? true,
        priority: request.priority ?? 0,
        kind: request.kind ?? (expiresAt !== null ? "grant" : "manual"),
        owner: ruleOwner,
        userId: owner,
        contextId,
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
        const ruleId = yield* rules.insert({ id, organizationId, ...columns });
        yield* rules.replaceTargets({ organizationId, ruleId, targets });
        return yield* getRule(organizationId, ruleId);
      }),
    );
  });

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
    yield* transactions.run(
      Effect.andThen(
        rules.update({ organizationId, ruleId, ...columns }),
        rules.replaceTargets({ organizationId, ruleId, targets }),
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
    yield* rules.lock({ organizationId: membership.id, ruleId });
    const current = yield* removable(membership, userId, ruleId);
    const removed = edit.removeTargets ?? [];
    const put = putInLists(current, Rule.listsOf(edit));
    const kept = (list: ReadonlyArray<Bundle.Item>) =>
      list.filter((target) => !removed.some((gone) => Rule.sameTarget(gone, target)));
    const targets: Rule.TargetLists = { on: kept(put.on), offer: kept(put.offer), off: kept(put.off) };
    const mergedTighten: Rule.Tightenings = Object.fromEntries(
      Object.entries({ ...current.tighten, ...edit.tighten }).flatMap(([key, policy]) => {
        const normalized = Rule.normalizeTightening(policy);
        return Rule.isNoTightening(normalized) ? [] : [[key, normalized] as const];
      }),
    );
    if (Rule.targetCount(targets) === 0 && Object.keys(mergedTighten).length === 0) {
      yield* rules.delete(ruleId);
      return null;
    }
    return yield* updateRule(membership, userId, ruleId, {
      name: edit.name ?? current.name,
      description: edit.description ?? current.description,
      enabled: edit.enabled ?? current.enabled,
      priority: edit.priority ?? current.priority,
      kind: current.kind,
      owner: current.owner,
      contextId: edit.contextId === undefined ? current.contextId : edit.contextId,
      when: edit.when ?? current.when,
      ...targets,
      mode: current.mode,
      tighten: mergedTighten,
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
    const contextId = request.contextId ?? null;
    const when = Rule.conditionsOf(request.when ?? {});
    const expiresAt = request.expiresAt ?? null;
    const orgWide = isOrgWide(owner);
    const mode = action === "add" && orgWide ? (request.mode ?? "default") : "default";

    if (request.ruleId !== undefined) {
      const updated = yield* editRule(membership, userId, request.ruleId, { [list]: targets }).pipe(
        Effect.catchTag("RuleNotFound", () =>
          Effect.fail(new Session.InvalidRequest({ message: `Rule ${request.ruleId} was not found` })),
        ),
      );
      return { rule: updated?.id ?? null, changed: [request.ruleId] } satisfies Selection.StateSet;
    }

    const covers = (ruleTarget: Bundle.Item, target: Bundle.Item, ruleAction: Rule.Action) =>
      Rule.sameTarget(ruleTarget, target) ||
      (action === "remove" &&
        ruleAction === "add" &&
        Bundle.Item.guards.Resource(target) &&
        target.connection === undefined &&
        Bundle.Item.guards.Resource(ruleTarget) &&
        ruleTarget.resourceId === target.resourceId);

    const existingQuick =
      expiresAt !== null
        ? []
        : (yield* listRules(membership.id, userId)).filter(
            (rule) =>
              rule.kind === "quick" &&
              rule.enabled &&
              rule.expiresAt === null &&
              Rule.sameOwner(rule.owner, owner) &&
              rule.contextId === contextId &&
              Rule.sameConditions(rule.when, when) &&
              (orgWide ? rule.userId === null : rule.userId === userId),
          );

    const reusable = existingQuick.find((rule) => rule.mode === mode);
    const goneOf = (rule: Rule.Rule) =>
      Rule.targetsOf(rule).flatMap(({ list: ruleList, target: ruleTarget }) => {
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

    const changed: Array<Rule.RuleId> = [];
    const undone = new Set<Bundle.Item>();
    const at = request.at;
    for (const rule of existingQuick) {
      // When `at` is absent and we have a same-mode quick rule to reuse, keep it alive across a list move.
      if (at === undefined && reusable !== undefined && rule.id === reusable.id) {
        continue;
      }
      const gone = goneOf(rule);
      if (gone.length > 0) {
        yield* editRule(membership, userId, rule.id, { removeTargets: gone }).pipe(
          Effect.catchTag("RuleNotFound", Effect.die),
        );
        changed.push(rule.id);
      }
    }

    const reusableGone = at === undefined && reusable !== undefined ? goneOf(reusable) : [];
    const selection = at === undefined ? undefined : yield* explain(membership, userId, at);
    const needed = targets.filter((target) => {
      if (selection === undefined || !Bundle.Item.guards.Resource(target)) {
        return action !== "remove" || !undone.has(target);
      }
      return stateIn(selection, target) !== action;
    });
    if (needed.length === 0) {
      if (reusable !== undefined && reusableGone.length > 0) {
        yield* editRule(membership, userId, reusable.id, { removeTargets: reusableGone }).pipe(
          Effect.catchTag("RuleNotFound", Effect.die),
        );
        changed.push(reusable.id);
      }
      return { rule: null, changed } satisfies Selection.StateSet;
    }

    // Reuse an existing lasting quick rule of the same owner, scope, and mode if one still exists.
    const liveReusable =
      expiresAt !== null
        ? undefined
        : at === undefined
          ? reusable
          : (yield* listRules(membership.id, userId)).find(
              (rule) =>
                rule.kind === "quick" &&
                rule.enabled &&
                rule.expiresAt === null &&
                rule.mode === mode &&
                Rule.sameOwner(rule.owner, owner) &&
                rule.contextId === contextId &&
                Rule.sameConditions(rule.when, when) &&
                (orgWide ? rule.userId === null : rule.userId === userId),
            );
    if (liveReusable !== undefined) {
      const drop = reusableGone.filter((item) => !needed.some((target) => Rule.sameTarget(item, target)));
      const updated = yield* editRule(
        membership,
        userId,
        liveReusable.id,
        drop.length > 0 ? { [list]: needed, removeTargets: drop } : { [list]: needed },
      ).pipe(Effect.catchTag("RuleNotFound", Effect.die));
      if (drop.length > 0) {
        changed.push(liveReusable.id);
      }
      return { rule: updated?.id ?? liveReusable.id, changed } satisfies Selection.StateSet;
    }

    const contextName =
      contextId === null
        ? null
        : Option.match(yield* contexts.find({ organizationId: membership.id, contextId }), {
            onNone: () => null,
            onSome: (ctx) => ctx.name,
          });
    const kind: Rule.RuleKind = request.kind ?? (expiresAt !== null ? "grant" : "quick");
    const name = request.name ?? defaultQuickRuleName(contextName, when, kind, needed);
    const rule = yield* createRule(membership, userId, {
      name,
      description: request.description ?? "",
      kind,
      owner,
      contextId,
      when,
      [list]: needed,
      mode,
      expiresAt,
    });
    return { rule: rule.id, changed } satisfies Selection.StateSet;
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
    yield* contexts.deleteOwnedBy({ organizationId, userId });
    yield* resources.deleteOwnedBy({ organizationId, userId });
    yield* memories.deleteOwnedBy({ organizationId, userId });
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
      const contextId =
        share.contextId === undefined || share.contextId === null
          ? null
          : yield* decodeContextId(share.contextId).pipe(
              Effect.mapError((error) => new Session.InvalidRequest({ message: formatIssue(error.issue) })),
            );
      yield* resources.finishDraft({ organizationId, resourceId });
      yield* setState(membership, userId, {
        owner: Rule.Owner.cases.User.make({}),
        contextId,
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
    signals: ReadonlyArray<ContextSignal.ContextSignal>,
    grants: ReadonlyArray<SelectionEngine.Grant> = [],
  ) {
    const [all, allBundles, allContexts, applying, teams] = yield* Effect.all(
      [
        listResources(organizationId),
        listBundles(organizationId),
        listContexts(organizationId),
        listRules(organizationId, userId),
        organizations.teamsOf(organizationId, userId),
      ],
      { concurrency: "unbounded" },
    );
    return SelectionEngine.resolve({
      resources: all.filter((resource) => MemberAccess.servedTo(resource, userId)),
      bundles: allBundles.filter((bundle) => bundle.ownerId === null || bundle.ownerId === userId),
      contexts: allContexts.filter((ctx) => ctx.ownerId === null || ctx.ownerId === userId),
      rules: applying,
      teams: SelectionEngine.orderTeams(teams),
      client: client === null ? null : { id: client.id, slug: client.slug, name: client.name },
      context,
      signals,
      now: yield* DateTime.now,
      grants,
    });
  });

  const explain: Configuration["Service"]["explain"] = Effect.fn("Configuration.explain")(function* (
    membership: Session.Membership,
    callerId: Session.UserId,
    request: Selection.ExplainRequest,
  ) {
    const userId = request.userId ?? callerId;
    yield* checkActingFor(membership, callerId, userId);
    const client = request.clientId === null ? null : yield* clients.get(userId, request.clientId);
    const signals = SelectionEngine.contextSignals(client, null, request.signals ?? []);
    return yield* resolve(membership.id, userId, client, request.context, signals);
  });

  const knownContextSignals = Effect.fn("Configuration.knownContextSignals")(function* (
    membership: Session.Membership,
    userId: Session.UserId,
  ) {
    const people = MemberAccess.isManager(membership)
      ? (yield* authStore.members(membership.id)).map((member) => member.user.id)
      : [userId];
    const [clientSignals, contextSignals] = yield* Effect.all([
      clientStore.signalsOf(people),
      contextStore.signalsOf(people),
    ]);
    const found: ReadonlyArray<readonly [ReadonlyArray<string>, ContextSignal.Source]> = [
      ...clientSignals.map((row) => [ContextSignal.ofClient(row), "client"] as const),
      ...contextSignals.map((row) => [row.signals, "request"] as const),
      ...contextSignals.flatMap((row) =>
        row.harness === null ? [] : [[[`harness:${row.harness}`], "harness"] as const],
      ),
    ];
    const known = new Map<string, ContextSignal.Source>();
    for (const signal of Harness.known.map(ContextSignal.harness)) {
      known.set(signal, "harness");
    }
    for (const [signals, source] of found) {
      for (const signal of signals) {
        if (Resource.isLabel(signal) && !known.has(signal)) {
          known.set(signal, source);
        }
      }
    }
    return [...known]
      .map(([signal, source]): ContextSignal.KnownSignal => ({ signal, source }))
      .toSorted(Order.mapInput(Order.String, (entry) => entry.signal));
  });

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
    visibleBundles,
    createBundle: announcing(createBundle, (member) => configChanged(member.membership.id)),
    updateBundle: announcing(updateBundle, (member) => configChanged(member.membership.id)),
    removeBundle: announcing(removeBundle, (member) => configChanged(member.membership.id)),
    listContexts,
    visibleContexts,
    createContext: announcing(createContext, (member) =>
      Effect.andThen(configChanged(member.membership.id), selectionChanged(member.membership.id, null)),
    ),
    updateContext: announcing(updateContext, (member) =>
      Effect.andThen(configChanged(member.membership.id), selectionChanged(member.membership.id, null)),
    ),
    removeContext: announcing(removeContext, (member) =>
      Effect.andThen(configChanged(member.membership.id), selectionChanged(member.membership.id, null)),
    ),
    listRules,
    listPeopleRules,
    createRule: announcing(createRule, (membership, userId, request) =>
      selectionChanged(membership.id, isOrgWide(request.owner) ? null : (request.userId ?? userId)),
    ),
    updateRule: announcing(updateRule, (membership) => selectionChanged(membership.id, null)),
    removeRule: announcing(removeRule, (membership) => selectionChanged(membership.id, null)),
    editRule: announcing(editRule, (membership) => selectionChanged(membership.id, null)),
    setState: announcing(setState, (membership, userId, request) =>
      selectionChanged(membership.id, isOrgWide(request.owner) ? null : userId),
    ),
    forgetMember: announcing(forgetMember, (organizationId) =>
      Effect.andThen(configChanged(organizationId), selectionChanged(organizationId, null)),
    ),
    removeTeam: announcing(removeTeam, (organizationId) => selectionChanged(organizationId, null)),
    checkActingFor,
    resolve,
    explain,
    knownContextSignals,
  });
});

export const ConfigurationLive: Layer.Layer<
  Configuration,
  never,
  | ResourceStore
  | BundleStore
  | ContextStore
  | MemoryStore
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
