import * as Bundle from "@agx-hub/domain/Bundle";
import * as ContextTag from "@agx-hub/domain/ContextTag";
import * as Harness from "@agx-hub/domain/Harness";
import * as Organization from "@agx-hub/domain/Organization";
import * as Resource from "@agx-hub/domain/Resource";
import * as Rule from "@agx-hub/domain/Rule";
import * as Session from "@agx-hub/domain/Session";
import * as Team from "@agx-hub/domain/Team";
import type * as Selection from "@agx-hub/domain/Selection";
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
import * as EventBus from "./EventBus.ts";
import * as Clients from "./Clients.ts";
import * as Organizations from "./Organizations.ts";
import * as ResourceStore from "./ResourceStore.ts";
import * as RuleStore from "./RuleStore.ts";
import * as SelectionEngine from "./SelectionEngine.ts";
import * as MemberAccess from "./MemberAccess.ts";
import { Configuration } from "./Configuration.ts";

/** Rule failures sharing cannot run into: it names an existing resource, a checked team, and the caller themselves. */
const impossibleRuleErrors = {
  InvalidRequest: Effect.die,
  MemberNotFound: Effect.die,
  BundleNotFound: Effect.die,
} as const;

const isTag = Schema.is(Resource.Tag);

/** `run`, then `announce` with the same arguments once it succeeded. */
const announcing =
  <Args extends ReadonlyArray<unknown>, A, E>(
    run: (...args: Args) => Effect.Effect<A, E>,
    announce: (...args: Args) => Effect.Effect<void>,
  ) =>
  (...args: Args): Effect.Effect<A, E> =>
    Effect.tap(run(...args), () => announce(...args));

export const makeConfiguration = Effect.fn("makeConfiguration")(function* () {
  const sql = yield* SqlClient.SqlClient;
  const clients = yield* Clients.Clients;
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
    if (!MemberAccess.isManager(membership)) {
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
    yield* clients.removeAllIn(userId, organizationId);
    yield* sql`DELETE FROM rules WHERE organization_id = ${organizationId} AND user_id = ${userId}`;
    yield* ResourceStore.deleteWhere(sql, sql`organization_id = ${organizationId} AND owner_user_id = ${userId}`);
    yield* dropEmptyRules(organizationId);
  }, sql.withTransaction);

  const removeTeam = Effect.fn("Configuration.removeTeam")(function* (
    organizationId: Session.OrganizationId,
    teamId: Team.TeamId,
  ) {
    const deleted = yield* sql`
      DELETE FROM teams
      WHERE organization_id = ${organizationId} AND id = ${teamId}
      RETURNING id
    `;
    if (deleted.length === 0) {
      return yield* new Team.TeamNotFound({ teamId });
    }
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
    if (!MemberAccess.visibleTo(resource, userId, MemberAccess.isManager(membership))) {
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
        WHERE organization_id = ${organizationId} AND id = ${resourceId}
      `;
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
    yield* sql`
      UPDATE resources SET owner_user_id = NULL, draft = false
      WHERE organization_id = ${organizationId} AND id = ${resourceId}
    `;
    // The mode is part of what a rule is: a resource shared with another mode moves to that mode's rule.
    yield* setState(membership, userId, { owner, action: "add", targets, mode: share.mode }).pipe(
      Effect.catchTags({ ...impossibleRuleErrors, ClientNotFound: Effect.die }),
    );
    return yield* getResource(organizationId, resourceId);
  }, sql.withTransaction);

  // Selection

  const resolve = Effect.fn("Configuration.resolve")(function* (
    organizationId: Session.OrganizationId,
    userId: Session.UserId,
    client: Clients.Settings | null,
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
      resources: resources.filter((resource) => MemberAccess.servedTo(resource, userId)),
      bundles,
      rules,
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

  const KnownRow = Schema.Struct({
    name: Schema.NullOr(Schema.String),
    tags: Schema.Array(Schema.String),
    source: ContextTag.Source,
  });

  const knownContextTags = Effect.fn("Configuration.knownContextTags")(function* (
    membership: Session.Membership,
    userId: Session.UserId,
  ) {
    const people = MemberAccess.isManager(membership)
      ? sql`SELECT user_id FROM members WHERE organization_id = ${membership.id}`
      : sql`SELECT ${userId}::text`;
    const rows = yield* SqlSchema.findAll({
      Request: Schema.Void,
      Result: KnownRow,
      execute: () => sql`
        SELECT slug AS name, tags, 'client' AS source FROM clients WHERE user_id IN (${people})
        UNION ALL
        SELECT NULL, tags, 'request' FROM mcp_contexts WHERE user_id IN (${people})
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
      const tags = row.name === null ? row.tags : ContextTag.ofClient({ slug: row.name, tags: row.tags });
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

export const ConfigurationLive: Layer.Layer<
  Configuration,
  never,
  SqlClient.SqlClient | Clients.Clients | Organizations.Organizations | EventBus.EventBus
> = Layer.effect(Configuration, makeConfiguration()).pipe(Layer.provide(SecureRandom.layerWebCrypto));
