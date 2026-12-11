import * as NamedContext from "@agx-hub/domain/NamedContext";
import * as Rule from "@agx-hub/domain/Rule";
import * as Session from "@agx-hub/domain/Session";
import * as Team from "@agx-hub/domain/Team";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Match from "effect/Match";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import * as SqlSchema from "effect/sql/SqlSchema";
import * as Database from "./Database.ts";
import { itemColumns, itemJson } from "./BundleStoreLive.ts";
import { RuleStore } from "./RuleStore.ts";
import type { RuleColumns, RuleKey } from "./RuleStore.ts";
import type * as SelectionEngine from "./SelectionEngine.ts";

const RuleRow = Schema.Struct({
  id: Rule.RuleId,
  seq: Schema.FiniteFromString,
  name: Schema.String,
  description: Schema.String,
  enabled: Schema.Boolean,
  priority: Rule.Priority,
  kind: Rule.RuleKind,
  owner: Rule.OwnerKind,
  team_id: Schema.NullOr(Team.TeamId),
  user_id: Schema.NullOr(Session.UserId),
  context_id: Schema.NullOr(NamedContext.ContextId),
  conditions: Rule.Conditions,
  mode: Rule.CascadeMode,
  targets: Rule.TargetLists,
  tighten: Rule.Tightenings,
  expires_at: Schema.NullOr(Schema.DateTimeUtcFromDate),
  created_at: Schema.DateTimeUtcFromDate,
});
type RuleRow = typeof RuleRow.Type;

/** The rule a row holds; the table's checks guarantee a team rule has its team. */
const toRule = Effect.fn("RuleStore.toRule")(function* (row: RuleRow) {
  const owner: Rule.Owner = yield* Match.value(row.owner).pipe(
    Match.when("org", () => Effect.succeed(Rule.Owner.cases.Org.make({}))),
    Match.when("team", () =>
      row.team_id === null
        ? Effect.die(`Team rule ${row.id} has no team`)
        : Effect.succeed(Rule.Owner.cases.Team.make({ teamId: row.team_id })),
    ),
    Match.when("user", () => Effect.succeed(Rule.Owner.cases.User.make({}))),
    Match.exhaustive,
  );
  const rule: SelectionEngine.StoredRule = {
    id: row.id,
    seq: row.seq,
    name: row.name,
    description: row.description,
    enabled: row.enabled,
    priority: row.priority,
    kind: row.kind,
    owner,
    contextId: row.context_id,
    when: row.conditions,
    ...row.targets,
    mode: row.mode,
    tighten: row.tighten,
    expiresAt: row.expires_at,
    userId: row.user_id,
    createdAt: row.created_at,
  };
  return rule;
});

const encodeConditionsJson = Schema.encodeEffect(Schema.fromJsonString(Rule.Conditions));
const encodeTightenJson = Schema.encodeEffect(Schema.fromJsonString(Rule.Tightenings));
const expiresColumn = (expiresAt: DateTime.Utc | null) => (expiresAt === null ? null : DateTime.toDateUtc(expiresAt));
const teamOf = (owner: Rule.Owner) => (Rule.Owner.guards.Team(owner) ? owner.teamId : null);

/** A rule target row as inserted; a type alias so it fits `sql.insert`'s record parameter. */
type RuleTargetInsert = {
  readonly organization_id: string;
  readonly rule_id: string;
  readonly list: Rule.List;
  readonly position: number;
  readonly resource_id: string | null;
  readonly bundle_id: string | null;
  readonly label: string | null;
  readonly connection_name: string | null;
};

const decodeRuleIds = Schema.decodeUnknownEffect(Schema.Array(Schema.Struct({ id: Rule.RuleId })));
const count = (rows: ReadonlyArray<unknown>) => rows.length;

export const makeRuleStore = Effect.fn("makeRuleStore")(function* () {
  const sql = yield* SqlClient.SqlClient;

  const target = sql.literal(itemJson("t.resource_id", "t.bundle_id", "t.label", "t.connection_name"));
  const selectRules = sql`
    SELECT id, seq::text AS seq, name, description, enabled, priority, kind, owner, team_id, user_id, context_id,
           conditions, mode, tighten, expires_at,
           (
             SELECT jsonb_build_object(
               'on', coalesce(jsonb_agg(${target} ORDER BY t.position) FILTER (WHERE t.list = 'on'), '[]'::jsonb),
               'offer', coalesce(jsonb_agg(${target} ORDER BY t.position) FILTER (WHERE t.list = 'offer'), '[]'::jsonb),
               'off', coalesce(jsonb_agg(${target} ORDER BY t.position) FILTER (WHERE t.list = 'off'), '[]'::jsonb)
             )
             FROM rule_targets t WHERE t.rule_id = rules.id
           ) AS targets,
           created_at
    FROM rules
  `;

  const findRules = SqlSchema.findAll({
    Request: Schema.Struct({ organizationId: Session.OrganizationId, userId: Session.UserId }),
    Result: RuleRow,
    execute: ({ organizationId, userId }) => sql`
      ${selectRules}
      WHERE organization_id = ${organizationId} AND (user_id IS NULL OR user_id = ${userId})
      ORDER BY rules.seq
    `,
  });
  const list = Effect.fn("RuleStore.list")(function* (rules: {
    readonly organizationId: Session.OrganizationId;
    readonly userId: Session.UserId;
  }) {
    return yield* Effect.forEach(yield* findRules(rules), toRule);
  }, Database.failsAs("RuleStore.list"));

  const findPeopleRules = SqlSchema.findAll({
    Request: Session.OrganizationId,
    Result: RuleRow,
    execute: (organizationId) => sql`
      ${selectRules}
      WHERE organization_id = ${organizationId} AND owner = 'user'
        AND user_id IN (SELECT user_id FROM members WHERE organization_id = ${organizationId})
      ORDER BY rules.seq
    `,
  });
  const listPeople = Effect.fn("RuleStore.listPeople")(function* (organizationId: Session.OrganizationId) {
    return yield* Effect.forEach(yield* findPeopleRules(organizationId), toRule);
  }, Database.failsAs("RuleStore.listPeople"));

  const findRule = SqlSchema.findOneOption({
    Request: Schema.Struct({ organizationId: Session.OrganizationId, ruleId: Rule.RuleId }),
    Result: RuleRow,
    execute: ({ organizationId, ruleId }) => sql`
      ${selectRules} WHERE organization_id = ${organizationId} AND id = ${ruleId}
    `,
  });
  const find = Effect.fn("RuleStore.find")(function* (key: RuleKey) {
    const found = yield* findRule(key);
    return Option.isNone(found) ? Option.none() : Option.some(yield* toRule(found.value));
  }, Database.failsAs("RuleStore.find"));

  const lock = Effect.fn("RuleStore.lock")(function* ({ organizationId, ruleId }: RuleKey) {
    yield* sql`
      SELECT id FROM rules WHERE organization_id = ${organizationId} AND id = ${ruleId}
      FOR UPDATE
    `;
  }, Database.failsAs("RuleStore.lock"));

  const insert = Effect.fn("RuleStore.insert")(function* (
    rule: RuleColumns & { readonly id: string; readonly organizationId: Session.OrganizationId },
  ) {
    const conditions = yield* encodeConditionsJson(rule.conditions);
    const tighten = yield* encodeTightenJson(rule.tighten);
    const inserted = yield* decodeRuleIds(
      yield* sql`
        INSERT INTO rules (
          id, organization_id, name, description, enabled, priority, kind,
          owner, team_id, user_id, context_id, conditions, mode, tighten, expires_at
        )
        VALUES (
          ${rule.id}, ${rule.organizationId}, ${rule.name}, ${rule.description}, ${rule.enabled}, ${rule.priority},
          ${rule.kind}, ${Rule.ownerKindOf(rule.owner)}, ${teamOf(rule.owner)}, ${rule.userId}, ${rule.contextId},
          ${conditions}::jsonb, ${rule.mode}, ${tighten}::jsonb, ${expiresColumn(rule.expiresAt)}
        )
        RETURNING id
      `,
    );
    const ruleId = inserted[0]?.id;
    if (ruleId === undefined) {
      return yield* Effect.die("A rule insert answered no row");
    }
    return ruleId;
  }, Database.failsAs("RuleStore.insert"));

  const update = Effect.fn("RuleStore.update")(function* (rule: RuleKey & RuleColumns) {
    const { organizationId, ruleId } = rule;
    const conditions = yield* encodeConditionsJson(rule.conditions);
    const tighten = yield* encodeTightenJson(rule.tighten);
    yield* sql`
      UPDATE rules
      SET name = ${rule.name}, description = ${rule.description}, enabled = ${rule.enabled},
          priority = ${rule.priority}, kind = ${rule.kind},
          owner = ${Rule.ownerKindOf(rule.owner)}, team_id = ${teamOf(rule.owner)}, user_id = ${rule.userId},
          context_id = ${rule.contextId}, conditions = ${conditions}::jsonb, mode = ${rule.mode},
          tighten = ${tighten}::jsonb, expires_at = ${expiresColumn(rule.expiresAt)}
      WHERE organization_id = ${organizationId} AND id = ${ruleId}
    `;
  }, Database.failsAs("RuleStore.update"));

  const replaceTargets = Effect.fn("RuleStore.replaceTargets")(function* ({
    organizationId,
    ruleId,
    targets,
  }: RuleKey & { readonly targets: Rule.TargetLists }) {
    yield* lock({ organizationId, ruleId });
    yield* sql`DELETE FROM rule_targets WHERE rule_id = ${ruleId}`;
    const rows = Rule.targetsOf(targets).map(({ list, target }, index): RuleTargetInsert => {
      const columns = itemColumns(target);
      return {
        organization_id: organizationId,
        rule_id: ruleId,
        list,
        position: index,
        resource_id: columns.resourceId,
        bundle_id: columns.bundleId,
        label: columns.label,
        connection_name: columns.connection,
      };
    });
    const [head, ...rest] = rows;
    if (head !== undefined) {
      yield* sql`INSERT INTO rule_targets ${sql.insert([head, ...rest])}`;
    }
  }, Database.failsAs("RuleStore.replaceTargets"));

  const remove = Effect.fn("RuleStore.delete")(function* (ruleId: Rule.RuleId) {
    yield* sql`DELETE FROM rules WHERE id = ${ruleId}`;
  }, Database.failsAs("RuleStore.delete"));

  const deleteEmptyIn = Effect.fn("RuleStore.deleteEmptyIn")(function* (organizationId: Session.OrganizationId) {
    yield* sql`
      DELETE FROM rules r
      WHERE r.organization_id = ${organizationId}
        AND r.tighten = '{}'::jsonb
        AND NOT EXISTS (SELECT 1 FROM rule_targets t WHERE t.rule_id = r.id)
    `;
  }, Database.failsAs("RuleStore.deleteEmptyIn"));

  const deleteOwnedBy = Effect.fn("RuleStore.deleteOwnedBy")(function* (owner: {
    readonly organizationId: Session.OrganizationId;
    readonly userId: Session.UserId;
  }) {
    yield* sql`DELETE FROM rules WHERE organization_id = ${owner.organizationId} AND user_id = ${owner.userId}`;
  }, Database.failsAs("RuleStore.deleteOwnedBy"));

  const dropClientSignal = Effect.fn("RuleStore.dropClientSignal")(function* ({
    userId,
    signal,
  }: {
    readonly userId: Session.UserId;
    readonly signal: string;
  }) {
    // Dropping the client's signal from a `client` group of only it would widen the rule to every client.
    yield* sql`
      DELETE FROM rules
      WHERE user_id = ${userId} AND conditions -> 'signals' ? ${signal}::text
        AND NOT EXISTS (
          SELECT 1 FROM jsonb_array_elements_text(conditions -> 'signals') other
          WHERE other LIKE 'client:%' AND other <> ${signal}::text
        )
    `;
    yield* sql`
      UPDATE rules
      SET conditions = jsonb_set(conditions, '{signals}', (conditions -> 'signals') - ${signal}::text)
      WHERE user_id = ${userId} AND conditions -> 'signals' ? ${signal}::text
    `;
  }, Database.failsAs("RuleStore.dropClientSignal"));

  const deleteExpired = Effect.fn("RuleStore.deleteExpired")(function* (now: Date) {
    return count(yield* sql`DELETE FROM rules WHERE expires_at <= ${now} RETURNING id`);
  }, Database.failsAs("RuleStore.deleteExpired"));

  const deleteDeparted = Effect.map(
    sql`
      DELETE FROM rules r
      WHERE r.user_id IS NOT NULL
        AND NOT EXISTS (SELECT 1 FROM members m WHERE m.organization_id = r.organization_id AND m.user_id = r.user_id)
      RETURNING id
    `,
    count,
  ).pipe(Database.failsAs("RuleStore.deleteDeparted"), Effect.withSpan("RuleStore.deleteDeparted"));

  const deleteEmpty = Effect.map(
    sql`
      DELETE FROM rules r
      WHERE r.tighten = '{}'::jsonb
        AND NOT EXISTS (SELECT 1 FROM rule_targets t WHERE t.rule_id = r.id)
      RETURNING id
    `,
    count,
  ).pipe(Database.failsAs("RuleStore.deleteEmpty"), Effect.withSpan("RuleStore.deleteEmpty"));

  return RuleStore.of({
    list,
    listPeople,
    find,
    lock,
    insert,
    update,
    replaceTargets,
    delete: remove,
    deleteEmptyIn,
    deleteOwnedBy,
    dropClientSignal,
    deleteExpired,
    deleteDeparted,
    deleteEmpty,
  });
});

export const RuleStoreLive = Layer.effect(RuleStore, makeRuleStore());
