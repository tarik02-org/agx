import { Bundle, Resource, Rule, Session, Team } from "@agx-hub/domain";
import type { Selection } from "@agx-hub/domain";
import * as DateTime from "effect/DateTime";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as Match from "effect/Match";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import * as SqlError from "effect/sql/SqlError";
import * as SqlSchema from "effect/sql/SqlSchema";
import * as BundleStore from "./BundleStore.ts";
import type * as Configuration from "./Configuration.ts";
import * as Live from "./Live.ts";
import * as MemberAccess from "./MemberAccess.ts";
import * as Organizations from "./Organizations.ts";
import * as RandomId from "./RandomId.ts";
import type * as Database from "./Database.ts";
import type * as SelectionEngine from "./SelectionEngine.ts";

const RuleRow = Schema.Struct({
  id: Rule.RuleId,
  seq: Schema.FiniteFromString,
  owner: Rule.OwnerKind,
  team_id: Schema.NullOr(Team.TeamId),
  user_id: Schema.NullOr(Session.UserId),
  conditions: Rule.Conditions,
  action: Rule.Action,
  mode: Rule.CascadeMode,
  targets: Schema.Array(Bundle.Item),
  tighten: Rule.Tightenings,
  expires_at: Schema.NullOr(Schema.DateTimeUtcFromDate),
  created_at: Schema.DateTimeUtcFromDate,
});

const ConditionsJson = Schema.fromJsonString(Rule.Conditions);
const TightenJson = Schema.fromJsonString(Rule.Tightenings);
const encodeTighten = (tighten: Rule.Tightenings) => Schema.encodeEffect(TightenJson)(tighten);
const expiresColumn = (expiresAt: DateTime.Utc | null) => (expiresAt === null ? null : DateTime.toDateUtc(expiresAt));

/** A rule target row as inserted; a type alias so it fits `sql.insert`'s record parameter. */
type RuleTargetInsert = {
  readonly organization_id: string;
  readonly rule_id: string;
  readonly position: number;
  readonly resource_id: string | null;
  readonly bundle_id: string | null;
  readonly tag: string | null;
  readonly connection_name: string | null;
};

/** Targets each once, in the order first given. */
const uniqueTargets = (targets: ReadonlyArray<Bundle.Item>): ReadonlyArray<Bundle.Item> =>
  targets.filter((target, index) => targets.findIndex((other) => Rule.sameTarget(other, target)) === index);

const isUniqueViolationReason = Schema.is(SqlError.UniqueViolation);

/** Whether the database refused a row that the unique index or constraint `constraint` already has. */
const isUniqueViolation = (error: SqlError.SqlError, constraint: string): boolean =>
  isUniqueViolationReason(error.reason) && error.reason.constraint === constraint;

export const isOrgWide: (owner: Rule.Owner) => boolean = Rule.Owner.isAnyOf(["Org", "Team"]);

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

/** Deletes the rules whose last target went with a resource or bundle. */
export const dropEmptyRules = (sql: SqlClient.SqlClient, organizationId: Session.OrganizationId) =>
  Effect.asVoid(sql`
    UPDATE rules r SET deleted_at = now()
    WHERE r.organization_id = ${organizationId} AND r.deleted_at IS NULL
      AND NOT EXISTS (SELECT 1 FROM ${sql.literal(Live.ruleTargets)} t WHERE t.rule_id = r.id)
  `);

/**
 * What rules need of the rest of the configuration: the resources and bundles they name, whom a member acts for, and,
 * for `setState`, the selection where it acts.
 */
export interface Dependencies extends Pick<
  Configuration.Configuration["Service"],
  "getResource" | "checkActingFor" | "explain"
> {
  readonly getBundle: (
    organizationId: Session.OrganizationId,
    bundleId: Bundle.BundleId,
  ) => Effect.Effect<Bundle.Bundle, Bundle.BundleNotFound | Database.Failure>;
}

/**
 * An organization's rules: org, team and user rules in batches of targets. Permissions depend on a rule's owner, so
 * every change checks them here.
 */
export const make = Effect.fn("RuleStore.make")(function* ({
  getResource,
  getBundle,
  checkActingFor,
  explain,
}: Dependencies) {
  const sql = yield* SqlClient.SqlClient;
  const organizations = yield* Organizations.Organizations;
  const random = yield* SecureRandom.SecureRandom;

  const selectRules = sql`
    SELECT id, seq::text AS seq, owner, team_id, user_id, conditions, action, mode, tighten, expires_at,
           coalesce((
             SELECT jsonb_agg(${sql.literal(BundleStore.itemJson("t.resource_id", "t.bundle_id", "t.tag", "t.connection_name"))}
                              ORDER BY t.position)
             FROM ${sql.literal(Live.ruleTargets)} t WHERE t.rule_id = rules.id
           ), '[]'::jsonb) AS targets,
           created_at
    FROM ${sql.literal(Live.rules)} rules
  `;

  const lockRule = (organizationId: Session.OrganizationId, ruleId: string) =>
    sql`
      SELECT id FROM ${sql.literal(Live.rules)} rules WHERE organization_id = ${organizationId} AND id = ${ruleId}
      FOR UPDATE
    `;

  const deleteRule = (ruleId: string) =>
    sql`UPDATE rules SET deleted_at = now() WHERE id = ${ruleId} AND deleted_at IS NULL`.pipe(Effect.asVoid);

  const findRules = SqlSchema.findAll({
    Request: Schema.Struct({ organizationId: Session.OrganizationId, userId: Session.UserId }),
    Result: RuleRow,
    execute: ({ organizationId, userId }) => sql`
      ${selectRules}
      WHERE organization_id = ${organizationId} AND (user_id IS NULL OR user_id = ${userId})
      ORDER BY rules.seq
    `,
  });

  const findRule = SqlSchema.findOneOption({
    Request: Schema.Struct({ organizationId: Session.OrganizationId, ruleId: Rule.RuleId }),
    Result: RuleRow,
    execute: ({ organizationId, ruleId }) => sql`
      ${selectRules} WHERE organization_id = ${organizationId} AND id = ${ruleId}
    `,
  });

  /** The rule a row holds; the table's checks guarantee a team rule has its team. */
  const toRule = Effect.fn("Configuration.toRule")(function* (row: typeof RuleRow.Type) {
    const owner: Rule.Owner = yield* Match.value(row.owner).pipe(
      Match.when("Org", () => Effect.succeed(Rule.Owner.cases.Org.make({}))),
      Match.when("Team", () =>
        row.team_id === null
          ? Effect.die(`Team rule ${row.id} has no team`)
          : Effect.succeed(Rule.Owner.cases.Team.make({ teamId: row.team_id })),
      ),
      Match.when("User", () => Effect.succeed(Rule.Owner.cases.User.make({}))),
      Match.exhaustive,
    );
    const rule: SelectionEngine.StoredRule = {
      id: row.id,
      seq: row.seq,
      owner,
      when: row.conditions,
      action: row.action,
      targets: row.targets,
      mode: row.mode,
      tighten: row.tighten,
      expiresAt: row.expires_at,
      userId: row.user_id,
      createdAt: row.created_at,
    };
    return rule;
  });

  const findPeopleRules = SqlSchema.findAll({
    Request: Session.OrganizationId,
    Result: RuleRow,
    execute: (organizationId) => sql`
      ${selectRules}
      WHERE organization_id = ${organizationId} AND owner = 'User'
        AND user_id IN (SELECT user_id FROM members WHERE organization_id = ${organizationId})
      ORDER BY rules.seq
    `,
  });

  // Expiry follows the `Clock`, as approvals do, not the database's time.
  const unexpired = Effect.fn("Configuration.unexpired")(function* (rows: ReadonlyArray<typeof RuleRow.Type>) {
    const now = yield* DateTime.now;
    const rules = yield* Effect.forEach(rows, toRule);
    return rules.filter((rule) => !Rule.isExpired(rule, now));
  });

  const listRules = Effect.fn("Configuration.listRules")(function* (
    organizationId: Session.OrganizationId,
    userId: Session.UserId,
  ) {
    return yield* unexpired(yield* findRules({ organizationId, userId }));
  });

  const listPeopleRules = Effect.fn("Configuration.listPeopleRules")(function* (membership: Session.Membership) {
    if (!MemberAccess.isManager(membership)) {
      return yield* new Session.Forbidden({ message: "Only owners and admins see everyone's rules" });
    }
    return yield* unexpired(yield* findPeopleRules(membership.id));
  });

  /**
   * Checks that `callerId` may create the rule `request` describes, and answers its columns. `defaultOwner` is whose a
   * user rule is when `request.userId` is absent.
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
    if (request.mode !== "default" && (request.action !== "add" || !isOrgWide(ruleOwner))) {
      return yield* new Session.InvalidRequest({
        message: "Only additions of org or team rules have a cascade mode; use default",
      });
    }
    if (isOrgWide(ruleOwner) && request.userId !== undefined && request.userId !== callerId) {
      return yield* new Session.InvalidRequest({ message: "Org and team rules belong to no one member" });
    }
    const owner = isOrgWide(ruleOwner) ? null : (request.userId ?? defaultOwner);
    if (owner !== null && owner !== callerId) {
      yield* checkActingFor(membership, callerId, owner);
    }
    const teamId = Rule.Owner.guards.Team(ruleOwner) ? ruleOwner.teamId : null;
    if (teamId !== null && Option.isNone(yield* organizations.team(organizationId, teamId))) {
      return yield* new Team.TeamNotFound({ teamId });
    }
    const when = Rule.conditionsOf(request.when ?? {});
    const conditions = yield* Schema.encodeEffect(ConditionsJson)(when);
    const targets = uniqueTargets(request.targets);
    const expiresAt = request.expiresAt ?? null;
    if (expiresAt !== null && DateTime.isLessThanOrEqualTo(expiresAt, yield* DateTime.now)) {
      return yield* new Session.InvalidRequest({ message: "A rule's expiry must lie in the future" });
    }
    const tightenings = Object.entries(request.tighten ?? {}).flatMap(([resourceId, policy]) => {
      const normalized = Rule.normalizeTightening(policy);
      return Rule.isNoTightening(normalized) ? [] : [[resourceId, normalized] as const];
    });
    if (request.action === "remove" && tightenings.length > 0) {
      return yield* new Session.InvalidRequest({
        message: "Only rules that turn things on or offer them tighten policy",
      });
    }
    for (const [resourceId] of tightenings) {
      const named = targets.some((target) => Bundle.Item.guards.Resource(target) && target.resourceId === resourceId);
      if (!named) {
        return yield* new Session.InvalidRequest({
          message: `A rule tightens the policy only of MCP servers it names; ${resourceId} is not one of its targets`,
        });
      }
    }
    for (const target of targets) {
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
    return { owner, teamId, conditions, targets, tighten, expiresAt };
  });

  /**
   * Replaces a rule's targets, in the caller's transaction, under the rule's row lock. Targets naming a deleted
   * resource or bundle stay, before the new ones, so restoring it would find the rule as it was.
   */
  const writeTargets = Effect.fn("Configuration.writeTargets")(function* (
    organizationId: Session.OrganizationId,
    ruleId: string,
    targets: ReadonlyArray<Bundle.Item>,
  ) {
    yield* lockRule(organizationId, ruleId);
    yield* sql`
      DELETE FROM rule_targets
      WHERE rule_id = ${ruleId} AND position IN (
        SELECT position FROM ${sql.literal(Live.ruleTargets)} live WHERE live.rule_id = ${ruleId}
      )
    `;
    const [next] = yield* sql<{ position: number }>`
      SELECT coalesce(max(position) + 1, 0)::int AS position FROM rule_targets /* deleted rows too */
      WHERE rule_id = ${ruleId}
    `;
    const first = next?.position ?? 0;
    const rows = targets.map((target, index): RuleTargetInsert => {
      const columns = BundleStore.itemColumns(target);
      return {
        organization_id: organizationId,
        rule_id: ruleId,
        position: first + index,
        resource_id: columns.resourceId,
        bundle_id: columns.bundleId,
        tag: columns.tag,
        connection_name: columns.connection,
      };
    });
    const [head, ...rest] = rows;
    if (head !== undefined) {
      yield* sql`INSERT INTO rule_targets ${sql.insert([head, ...rest])}`;
    }
  });

  const getRule = Effect.fn("Configuration.getRule")(function* (
    organizationId: Session.OrganizationId,
    ruleId: Rule.RuleId,
  ) {
    const row = yield* findRule({ organizationId, ruleId });
    if (Option.isNone(row)) {
      return yield* Effect.die(`Rule ${ruleId} vanished after it was written`);
    }
    const { seq: _seq, ...rule } = yield* toRule(row.value);
    return rule;
  });

  const createRule = Effect.fn("Configuration.createRule")(function* (
    membership: Session.Membership,
    userId: Session.UserId,
    request: Rule.CreateRule,
  ) {
    const organizationId = membership.id;
    const { owner, teamId, conditions, targets, tighten, expiresAt } = yield* prepareRule(
      membership,
      userId,
      request,
      userId,
    );
    const expires = expiresColumn(expiresAt);
    const id = yield* RandomId.make("rul_").pipe(Effect.provideService(SecureRandom.SecureRandom, random));
    const tightenJson = yield* encodeTighten(tighten);
    return yield* sql.withTransaction(
      Effect.gen(function* () {
        // One rule per owner, conditions, action, mode and expiry (`rules_unique_scope`): a rule like one that exists
        // adds its targets to it, its tightenings over the existing ones. The conflict locks the existing row until
        // its targets are written, so replicas creating the same rule at once take turns.
        const upserted = yield* sql<{ id: Rule.RuleId }>`
          INSERT INTO rules (id, organization_id, owner, team_id, user_id, conditions, action, mode, tighten, expires_at)
          VALUES (
            ${id}, ${organizationId}, ${request.owner._tag}, ${teamId}, ${owner}, ${conditions}::jsonb,
            ${request.action}, ${request.mode}, ${tightenJson}::jsonb, ${expires}
          )
          ON CONFLICT (organization_id, owner, team_id, user_id, (md5(conditions::text)), action, mode, expires_at)
            WHERE deleted_at IS NULL
          DO UPDATE SET tighten = rules.tighten || excluded.tighten
          RETURNING id
        `;
        const ruleId = upserted[0]?.id;
        if (ruleId === undefined) {
          return yield* Effect.die("A rule upsert answered no row");
        }
        if (ruleId === id) {
          yield* writeTargets(organizationId, ruleId, targets);
        } else {
          const current = yield* getRule(organizationId, ruleId);
          yield* writeTargets(organizationId, ruleId, uniqueTargets([...current.targets, ...targets]));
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
    const found = yield* findRule({ organizationId: membership.id, ruleId });
    if (Option.isNone(found)) {
      return yield* new Rule.RuleNotFound({ ruleId });
    }
    const row = found.value;
    // Another member's rules are for managers only.
    const othersRule = row.user_id !== null && row.user_id !== userId;
    if (othersRule && !MemberAccess.isManager(membership)) {
      return yield* new Rule.RuleNotFound({ ruleId });
    }
    if (row.user_id === null && !MemberAccess.isManager(membership)) {
      return yield* new Session.Forbidden({ message: "Only owners and admins change org and team rules" });
    }
    return row;
  });

  const updateRule = Effect.fn("Configuration.updateRule")(function* (
    membership: Session.Membership,
    userId: Session.UserId,
    ruleId: Rule.RuleId,
    request: Rule.UpdateRule,
  ) {
    const current = yield* removable(membership, userId, ruleId);
    const { owner, teamId, conditions, targets, tighten, expiresAt } = yield* prepareRule(
      membership,
      userId,
      request,
      current.user_id ?? userId,
    );
    const expires = expiresColumn(expiresAt);
    const tightenJson = yield* encodeTighten(tighten);
    yield* sql
      .withTransaction(
        Effect.gen(function* () {
          yield* sql`
            UPDATE rules
            SET owner = ${request.owner._tag}, team_id = ${teamId}, user_id = ${owner},
                conditions = ${conditions}::jsonb, action = ${request.action}, mode = ${request.mode},
                tighten = ${tightenJson}::jsonb, expires_at = ${expires}
            WHERE organization_id = ${membership.id} AND id = ${ruleId} AND deleted_at IS NULL
          `;
          yield* writeTargets(membership.id, ruleId, targets);
        }),
      )
      .pipe(
        // Rules stay one per owner, conditions, action, mode and expiry: a change making this one another's twin is
        // refused, naming the twin.
        Effect.catchTag("SqlError", (error) =>
          Effect.gen(function* () {
            if (!isUniqueViolation(error, "rules_unique_scope")) {
              return yield* error;
            }
            const twin = yield* sql<{ id: string }>`
              SELECT id FROM ${sql.literal(Live.rules)} rules
              WHERE organization_id = ${membership.id} AND id <> ${ruleId} AND owner = ${request.owner._tag}
                AND team_id IS NOT DISTINCT FROM ${teamId} AND user_id IS NOT DISTINCT FROM ${owner}
                AND conditions = ${conditions}::jsonb AND action = ${request.action} AND mode = ${request.mode}
                AND expires_at IS NOT DISTINCT FROM ${expires}
            `;
            const named = twin[0] === undefined ? "Another rule" : `Rule ${twin[0].id}`;
            return yield* new Session.InvalidRequest({
              message: `${named} already has this owner, these conditions, action and mode; add the targets to it`,
            });
          }),
        ),
      );
    return yield* getRule(membership.id, ruleId);
  });

  const editRule = Effect.fn("Configuration.editRule")(function* (
    membership: Session.Membership,
    userId: Session.UserId,
    ruleId: Rule.RuleId,
    edit: Rule.EditRule,
  ) {
    // The rule's row lock, held until its targets are written, so concurrent edits each see the other's targets.
    yield* lockRule(membership.id, ruleId);
    const current = yield* toRule(yield* removable(membership, userId, ruleId));
    const removed = edit.removeTargets ?? [];
    const targets = uniqueTargets([...current.targets, ...(edit.addTargets ?? [])]).filter(
      (target) => !removed.some((gone) => Rule.sameTarget(gone, target)),
    );
    const [first, ...rest] = targets;
    if (first === undefined) {
      yield* deleteRule(ruleId);
      return null;
    }
    const kept = new Set<string>(
      targets.flatMap((target) => (Bundle.Item.guards.Resource(target) ? [target.resourceId] : [])),
    );
    const tighten = Object.fromEntries(
      Object.entries({ ...current.tighten, ...edit.tighten }).filter(([resourceId]) => kept.has(resourceId)),
    );
    return yield* updateRule(membership, userId, ruleId, {
      owner: current.owner,
      when: edit.when ?? current.when,
      action: current.action,
      mode: current.mode,
      targets: [first, ...rest],
      tighten,
      expiresAt: current.expiresAt,
    });
  }, sql.withTransaction);

  const setState = Effect.fn("Configuration.setState")(function* (
    membership: Session.Membership,
    userId: Session.UserId,
    request: Selection.SetState,
  ) {
    const { owner, action, targets } = request;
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
              (orgWide ? rule.userId === null : rule.userId === userId) &&
              (rule.action !== action || rule.mode !== mode),
          );
    const changed: Array<Rule.RuleId> = [];
    const undone = new Set<Bundle.Item>();
    for (const rule of lasting) {
      const gone = rule.targets.filter((ruleTarget) =>
        targets.some((target) => {
          const hit = covers(ruleTarget, target, rule.action);
          if (hit && rule.action !== action) {
            undone.add(target);
          }
          return hit;
        }),
      );
      if (gone.length > 0) {
        yield* editRule(membership, userId, rule.id, { removeTargets: gone }).pipe(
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
    const [first, ...rest] = needed;
    if (first === undefined) {
      const done: Selection.StateSet = { rule: null, changed };
      return done;
    }
    const rule = yield* createRule(membership, userId, {
      owner,
      when,
      action,
      targets: [first, ...rest],
      mode,
      expiresAt,
    });
    const done: Selection.StateSet = { rule: rule.id, changed: changed.filter((id) => id !== rule.id) };
    return done;
  }, sql.withTransaction);

  const removeRule = Effect.fn("Configuration.removeRule")(function* (
    membership: Session.Membership,
    userId: Session.UserId,
    ruleId: Rule.RuleId,
  ) {
    yield* removable(membership, userId, ruleId);
    yield* deleteRule(ruleId);
  });

  return { listRules, listPeopleRules, createRule, updateRule, editRule, setState, removeRule };
});
