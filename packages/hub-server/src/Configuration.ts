import { Bundle, ContextTag, Harness, Organization, Resource, Rule, Session, Team } from "@agx-hub/domain";
import type { Machine, Selection } from "@agx-hub/domain";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Order from "effect/Order";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import * as SqlSchema from "effect/sql/SqlSchema";
import * as BundleStore from "./BundleStore.ts";
import * as CredentialStore from "./CredentialStore.ts";
import * as EventBus from "./EventBus.ts";
import * as Live from "./Live.ts";
import * as Machines from "./Machines.ts";
import * as Organizations from "./Organizations.ts";
import * as ResourceStore from "./ResourceStore.ts";
import * as RuleStore from "./RuleStore.ts";
import * as SelectionEngine from "./SelectionEngine.ts";
import type * as Database from "./Database.ts";
import { isManager, servedTo, visibleTo } from "./MemberAccess.ts";
import type { Member } from "./MemberAccess.ts";

export { isManager, mayChange, requireManager, servedTo, visibleTo, type Member } from "./MemberAccess.ts";

type Failure = Database.Failure;

/** Why a rule may not be created as asked. */
export type RuleError =
  | Session.Forbidden
  | Session.InvalidRequest
  | Organization.MemberNotFound
  | Resource.ResourceNotFound
  | Bundle.BundleNotFound
  | Team.TeamNotFound;

/** Rule failures sharing cannot run into: it names an existing resource, a checked team, and the caller themselves. */
const impossibleRuleErrors = {
  InvalidRequest: Effect.die,
  MemberNotFound: Effect.die,
  BundleNotFound: Effect.die,
} as const;

const isTag = Schema.is(Resource.Tag);

/**
 * An organization's configuration: resources, bundles and rules, and the selection they resolve to. Every
 * operation is scoped to the organization it is given; permissions on rules depend on their owner, so `createRule`
 * and `removeRule` check them here, while the handlers check them for resources and bundles.
 */
export class Configuration extends Context.Service<
  Configuration,
  {
    readonly listResources: (
      organizationId: Session.OrganizationId,
    ) => Effect.Effect<ReadonlyArray<Resource.Resource>, Failure>;
    /** The resources the member sees (`visibleTo`). */
    readonly visibleResources: (member: Member) => Effect.Effect<ReadonlyArray<Resource.Resource>, Failure>;
    /** A resource the member sees; one they do not is not found. */
    readonly visibleResource: (
      member: Member,
      resourceId: Resource.ResourceId,
    ) => Effect.Effect<Resource.Resource, Resource.ResourceNotFound | Failure>;
    /** A resource the member sees and may change (`mayChange`). */
    readonly changeableResource: (
      member: Member,
      resourceId: Resource.ResourceId,
    ) => Effect.Effect<Resource.Resource, Resource.ResourceNotFound | Session.Forbidden | Failure>;
    /**
     * Creates a resource as the member: a personal one (`personal` or `draft`), or, for owners and admins, the
     * organization's.
     */
    readonly createResourceAs: (
      member: Member,
      request: Resource.CreateResource,
    ) => Effect.Effect<Resource.Resource, Resource.ResourceIdTaken | Session.Forbidden | Failure>;
    readonly updateResourceAs: (
      member: Member,
      resourceId: Resource.ResourceId,
      request: Resource.UpdateResource,
    ) => Effect.Effect<
      Resource.Resource,
      Resource.ResourceNotFound | Resource.ResourceKindChanged | Session.Forbidden | Failure
    >;
    readonly removeResourceAs: (
      member: Member,
      resourceId: Resource.ResourceId,
    ) => Effect.Effect<void, Resource.ResourceNotFound | Session.Forbidden | Failure>;
    readonly instructionHistory: (
      member: Member,
      resourceId: Resource.ResourceId,
    ) => Effect.Effect<Resource.InstructionHistory, Resource.ResourceNotFound | Session.InvalidRequest | Failure>;
    readonly rollbackInstruction: (
      member: Member,
      resourceId: Resource.ResourceId,
      request: Resource.RollbackInstruction,
    ) => Effect.Effect<
      Resource.Resource,
      | Resource.ResourceNotFound
      | Resource.InstructionVersionNotFound
      | Session.Forbidden
      | Session.InvalidRequest
      | Failure
    >;
    readonly getResource: (
      organizationId: Session.OrganizationId,
      resourceId: Resource.ResourceId,
    ) => Effect.Effect<Resource.Resource, Resource.ResourceNotFound | Failure>;
    /**
     * Decides who gets a resource: its owner only (`Me`, which finishes a draft), or a team or everyone, which makes it
     * the organization's (owners and admins) and assigns it with the cascade mode.
     */
    readonly shareResource: (
      membership: Session.Membership,
      userId: Session.UserId,
      resourceId: Resource.ResourceId,
      share: Resource.ShareResource,
    ) => Effect.Effect<
      Resource.Resource,
      Resource.ResourceNotFound | Session.Forbidden | Session.InvalidRequest | Team.TeamNotFound | Failure
    >;

    readonly listBundles: (
      organizationId: Session.OrganizationId,
    ) => Effect.Effect<ReadonlyArray<Bundle.Bundle>, Failure>;
    readonly createBundle: (
      membership: Session.Membership,
      request: Bundle.CreateBundle,
    ) => Effect.Effect<
      Bundle.Bundle,
      | Bundle.BundleIdTaken
      | Bundle.BundleCycle
      | Bundle.BundleNotFound
      | Resource.ResourceNotFound
      | Session.Forbidden
      | Failure
    >;
    readonly updateBundle: (
      membership: Session.Membership,
      bundleId: Bundle.BundleId,
      request: Bundle.UpdateBundle,
    ) => Effect.Effect<
      Bundle.Bundle,
      Bundle.BundleNotFound | Bundle.BundleCycle | Resource.ResourceNotFound | Session.Forbidden | Failure
    >;
    /** Deletes the bundle; rules it leaves without targets go too. */
    readonly removeBundle: (
      membership: Session.Membership,
      bundleId: Bundle.BundleId,
    ) => Effect.Effect<void, Bundle.BundleNotFound | Session.Forbidden | Failure>;

    /** The organization's org and team rules and the user's own rules, in creation order. */
    readonly listRules: (
      organizationId: Session.OrganizationId,
      userId: Session.UserId,
    ) => Effect.Effect<ReadonlyArray<SelectionEngine.StoredRule>, Failure>;
    /** Every member's user-level rules, in creation order; for managers only. */
    readonly listPeopleRules: (
      membership: Session.Membership,
    ) => Effect.Effect<ReadonlyArray<SelectionEngine.StoredRule>, Session.Forbidden | Failure>;
    /**
     * Adds a rule in the member's organization; only managers add org and team rules, and user rules for another
     * member (`request.userId`). When the owner has a rule with the same conditions, action and mode, the targets
     * join that one instead, which is answered.
     */
    readonly createRule: (
      membership: Session.Membership,
      userId: Session.UserId,
      request: Rule.CreateRule,
    ) => Effect.Effect<Rule.Rule, RuleError | Failure>;
    /**
     * Replaces a rule's owner, conditions, action, targets and mode, keeping its ID and age; the user must be allowed
     * to delete the rule and to create the new one. Without `request.userId`, a user rule stays with the person it
     * belongs to.
     */
    readonly updateRule: (
      membership: Session.Membership,
      userId: Session.UserId,
      ruleId: Rule.RuleId,
      request: Rule.UpdateRule,
    ) => Effect.Effect<Rule.Rule, RuleError | Rule.RuleNotFound | Failure>;
    /**
     * Changes a rule's batch (`Rule.EditRule`), with the permissions of `updateRule`; a rule left without
     * targets is deleted, and `null` answered.
     */
    readonly editRule: (
      membership: Session.Membership,
      userId: Session.UserId,
      ruleId: Rule.RuleId,
      edit: Rule.EditRule,
    ) => Effect.Effect<Rule.EditedRule, RuleError | Rule.RuleNotFound | Failure>;
    /** Turns targets on, on request or off, in one transaction (`Selection.SetState`), with `createRule`'s checks. */
    readonly setState: (
      membership: Session.Membership,
      userId: Session.UserId,
      request: Selection.SetState,
    ) => Effect.Effect<Selection.StateSet, RuleError | Machine.MachineNotFound | Failure>;
    /**
     * Deletes one of the user's own rules, or, for managers, an org or team rule or another member's rule. Another
     * member's rules are not found for anyone else.
     */
    readonly removeRule: (
      membership: Session.Membership,
      userId: Session.UserId,
      ruleId: Rule.RuleId,
    ) => Effect.Effect<void, Session.Forbidden | Rule.RuleNotFound | Failure>;
    /**
     * Forgets someone who left the organization: deletes their machines there with every credential bound to them,
     * their rules and their personal resources.
     */
    readonly forgetMember: (
      organizationId: Session.OrganizationId,
      userId: Session.UserId,
    ) => Effect.Effect<void, Failure>;
    /**
     * Deletes a team of the organization with its rules and shared credentials; an owner's or admin's to do, which the
     * caller checks. Its memberships stay, for a restore, and count for nothing.
     */
    readonly removeTeam: (
      organizationId: Session.OrganizationId,
      teamId: Team.TeamId,
    ) => Effect.Effect<void, Team.TeamNotFound | Failure>;

    /**
     * Checks that `callerId` may act for `userId` in the organization: it is themselves, or they are an owner or admin
     * and `userId` is a member.
     */
    readonly checkActingFor: (
      membership: Session.Membership,
      callerId: Session.UserId,
      userId: Session.UserId,
    ) => Effect.Effect<void, Session.Forbidden | Organization.MemberNotFound | Failure>;

    /**
     * The selection of the user on the machine in the context with its tags (all of them, see
     * `SelectionEngine.contextTags`), from the organization's configuration.
     */
    readonly resolve: (
      organizationId: Session.OrganizationId,
      userId: Session.UserId,
      machine: Machine.Machine | null,
      context: Selection.Context,
      tags: ReadonlyArray<ContextTag.ContextTag>,
      /** The grants of the connection's session (`McpContexts.Grants`). */
      grants?: ReadonlyArray<SelectionEngine.Grant>,
    ) => Effect.Effect<Selection.Selection, Failure>;
    /** The context tags pickers suggest (`ContextTag.KnownTag`): the user's, and for managers every member's. */
    readonly knownContextTags: (
      membership: Session.Membership,
      userId: Session.UserId,
    ) => Effect.Effect<ReadonlyArray<ContextTag.KnownTag>, Failure>;
    /**
     * The selection as `callerId` asks to see it: their own, or for managers another member's (`request.userId`), on a
     * machine of that person's.
     */
    readonly explain: (
      membership: Session.Membership,
      callerId: Session.UserId,
      request: Selection.ExplainRequest,
    ) => Effect.Effect<
      Selection.Selection,
      Session.Forbidden | Organization.MemberNotFound | Machine.MachineNotFound | Failure
    >;
  }
>()("@agx-hub/server/Configuration") {}

/** `run`, then `announce` with the same arguments once it succeeded. */
const announcing =
  <Args extends ReadonlyArray<unknown>, A, E>(
    run: (...args: Args) => Effect.Effect<A, E>,
    announce: (...args: Args) => Effect.Effect<void>,
  ) =>
  (...args: Args): Effect.Effect<A, E> =>
    Effect.tap(run(...args), () => announce(...args));

export const make = Effect.fn("Configuration.make")(function* () {
  const sql = yield* SqlClient.SqlClient;
  const machines = yield* Machines.Machines;
  const organizations = yield* Organizations.Organizations;
  const events = yield* EventBus.EventBus;

  const dropEmptyRules = (organizationId: Session.OrganizationId) => RuleStore.dropEmptyRules(sql, organizationId);
  const {
    listResources,
    getResource,
    visibleResources,
    visibleResource,
    changeableResource,
    createResourceAs,
    updateResourceAs,
    removeResourceAs,
    instructionHistory,
    rollbackInstruction,
  } = yield* ResourceStore.make({ dropEmptyRules });
  const { listBundles, getBundle, createBundle, updateBundle, removeBundle } = yield* BundleStore.make({
    dropEmptyRules,
  });

  const checkActingFor = Effect.fn("Configuration.checkActingFor")(function* (
    membership: Session.Membership,
    callerId: Session.UserId,
    userId: Session.UserId,
  ) {
    if (userId === callerId) {
      return;
    }
    if (!isManager(membership)) {
      return yield* new Session.Forbidden({ message: "Only owners and admins act for other members" });
    }
    if (Option.isNone(yield* organizations.member(membership.id, userId))) {
      return yield* new Organization.MemberNotFound({ memberId: userId });
    }
  });

  const { listRules, listPeopleRules, createRule, updateRule, editRule, setState, removeRule } = yield* RuleStore.make({
    getResource,
    getBundle,
    checkActingFor,
    explain: (membership, callerId, request) => explain(membership, callerId, request),
  });

  const forgetMember = Effect.fn("Configuration.forgetMember")(function* (
    organizationId: Session.OrganizationId,
    userId: Session.UserId,
  ) {
    yield* machines.removeAllIn(userId, organizationId);
    yield* sql`
      UPDATE rules SET deleted_at = now()
      WHERE organization_id = ${organizationId} AND user_id = ${userId} AND deleted_at IS NULL
    `;
    yield* ResourceStore.softDelete(sql, sql`organization_id = ${organizationId} AND owner_user_id = ${userId}`);
    yield* dropEmptyRules(organizationId);
  }, sql.withTransaction);

  const removeTeam = Effect.fn("Configuration.removeTeam")(function* (
    organizationId: Session.OrganizationId,
    teamId: Team.TeamId,
  ) {
    const deleted = yield* sql`
      UPDATE teams SET deleted_at = now()
      WHERE organization_id = ${organizationId} AND id = ${teamId} AND deleted_at IS NULL
      RETURNING id
    `;
    if (deleted.length === 0) {
      return yield* new Team.TeamNotFound({ teamId });
    }
    yield* sql`UPDATE rules SET deleted_at = now() WHERE team_id = ${teamId} AND deleted_at IS NULL`;
    yield* CredentialStore.softDelete(sql, sql`team_id = ${teamId}`);
  }, sql.withTransaction);

  // Sharing

  const shareResource = Effect.fn("Configuration.shareResource")(function* (
    membership: Session.Membership,
    userId: Session.UserId,
    resourceId: Resource.ResourceId,
    share: Resource.ShareResource,
  ) {
    const organizationId = membership.id;
    const resource = yield* getResource(organizationId, resourceId);
    if (!visibleTo(resource, userId, isManager(membership))) {
      return yield* new Resource.ResourceNotFound({ resourceId });
    }
    const targets = [Bundle.Item.cases.Resource.make({ resourceId })];
    if (Resource.ShareResource.guards.Me(share)) {
      if (resource.ownerId !== userId) {
        return yield* new Session.Forbidden({ message: "Only a personal resource's owner keeps it for themselves" });
      }
      const when = yield* Schema.decodeEffect(Rule.Conditions)(share.when ?? {}).pipe(
        Effect.mapError((error) => new Session.InvalidRequest({ message: error.message })),
      );
      yield* sql`
        UPDATE resources SET draft = false
        WHERE organization_id = ${organizationId} AND id = ${resourceId} AND deleted_at IS NULL
      `;
      yield* setState(membership, userId, {
        owner: Rule.Owner.cases.User.make({}),
        when,
        action: "add",
        targets,
      }).pipe(Effect.catchTags({ ...impossibleRuleErrors, MachineNotFound: Effect.die }));
      return yield* getResource(organizationId, resourceId);
    }
    if (!isManager(membership)) {
      return yield* new Session.Forbidden({ message: "Only owners and admins share resources with teams or everyone" });
    }
    const owner = Resource.ShareResource.guards.Team(share)
      ? Rule.Owner.cases.Team.make({ teamId: share.teamId })
      : Rule.Owner.cases.Org.make({});
    if (Rule.Owner.guards.Team(owner) && Option.isNone(yield* organizations.team(organizationId, owner.teamId))) {
      return yield* new Team.TeamNotFound({ teamId: owner.teamId });
    }
    yield* sql`
      UPDATE resources SET owner_user_id = NULL, draft = false
      WHERE organization_id = ${organizationId} AND id = ${resourceId} AND deleted_at IS NULL
    `;
    // The mode is part of what a rule is: a resource shared with another mode moves to that mode's rule.
    yield* setState(membership, userId, { owner, action: "add", targets, mode: share.mode }).pipe(
      Effect.catchTags({ ...impossibleRuleErrors, MachineNotFound: Effect.die }),
    );
    return yield* getResource(organizationId, resourceId);
  }, sql.withTransaction);

  // Selection

  const resolve = Effect.fn("Configuration.resolve")(function* (
    organizationId: Session.OrganizationId,
    userId: Session.UserId,
    machine: Machine.Machine | null,
    context: Selection.Context,
    tags: ReadonlyArray<ContextTag.ContextTag>,
    grants: ReadonlyArray<SelectionEngine.Grant> = [],
  ) {
    const [resources, bundles, rules, teams] = yield* Effect.all(
      [
        listResources(organizationId),
        listBundles(organizationId),
        listRules(organizationId, userId),
        organizations.teamsOf(organizationId, userId),
      ],
      { concurrency: "unbounded" },
    );
    return SelectionEngine.resolve({
      resources: resources.filter((resource) => servedTo(resource, userId)),
      bundles,
      rules,
      teams: SelectionEngine.orderTeams(teams),
      machine,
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
    const machine = request.machineId === null ? null : yield* machines.get(userId, request.machineId);
    const tags = SelectionEngine.contextTags(machine, null, request.tags ?? []);
    return yield* resolve(membership.id, userId, machine, request.context, tags);
  });

  const KnownRow = Schema.Struct({
    name: Schema.NullOr(Schema.String),
    tags: Schema.Array(Schema.String),
    source: ContextTag.Source,
  });

  const knownContextTags = Effect.fn("Configuration.knownContextTags")(function* (
    membership: Session.Membership,
    userId: Session.UserId,
  ) {
    const people = isManager(membership)
      ? sql`SELECT user_id FROM members WHERE organization_id = ${membership.id}`
      : sql`SELECT ${userId}::text`;
    const rows = yield* SqlSchema.findAll({
      Request: Schema.Void,
      Result: KnownRow,
      execute: () => sql`
        SELECT name, tags, 'machine' AS source FROM ${sql.literal(Live.machines)} m WHERE user_id IN (${people})
        UNION ALL
        SELECT NULL, tags, 'credential' FROM ${sql.literal(Live.apiTokens)} t WHERE user_id IN (${people})
        UNION ALL
        SELECT NULL, tags, 'credential' FROM ${sql.literal(Live.grantSettings)} g WHERE user_id IN (${people})
        UNION ALL
        SELECT NULL, tags, 'client' FROM mcp_contexts WHERE user_id IN (${people})
        UNION ALL
        SELECT NULL, jsonb_build_array('harness:' || harness), 'harness' FROM mcp_contexts
        WHERE harness IS NOT NULL AND user_id IN (${people})
      `,
    })(undefined);
    const known = new Map<string, ContextTag.Source>();
    for (const tag of Harness.known.map(ContextTag.harness)) {
      known.set(tag, "harness");
    }
    for (const row of rows) {
      const tags = row.name === null ? row.tags : ContextTag.ofMachine({ name: row.name, tags: row.tags });
      for (const tag of tags) {
        if (isTag(tag) && !known.has(tag)) {
          known.set(tag, row.source);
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
      selectionChanged(membership.id, RuleStore.isOrgWide(request.owner) ? null : (request.userId ?? userId)),
    ),
    // The rule may have moved between owners, so everyone in the organization lists again.
    updateRule: announcing(updateRule, (membership) => selectionChanged(membership.id, null)),
    // The rule is gone; it may have been an org or team rule, so everyone in the organization lists again.
    removeRule: announcing(removeRule, (membership) => selectionChanged(membership.id, null)),
    editRule: announcing(editRule, (membership) => selectionChanged(membership.id, null)),
    setState: announcing(setState, (membership, userId, request) =>
      selectionChanged(membership.id, RuleStore.isOrgWide(request.owner) ? null : userId),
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

export const layer: Layer.Layer<
  Configuration,
  never,
  SqlClient.SqlClient | Machines.Machines | Organizations.Organizations | EventBus.EventBus
> = Layer.effect(Configuration, make()).pipe(Layer.provide(SecureRandom.layerWebCrypto));
