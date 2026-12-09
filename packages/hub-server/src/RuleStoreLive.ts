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
import * as SqlError from "effect/sql/SqlError";
import * as SqlSchema from "effect/sql/SqlSchema";
import * as Database from "./Database.ts";
import { itemColumns, itemJson } from "./BundleStoreLive.ts";
import { RuleScopeTaken, RuleStore } from "./RuleStore.ts";
import type { RuleColumns, RuleKey } from "./RuleStore.ts";
import type * as SelectionEngine from "./SelectionEngine.ts";

const RuleRow = Schema.Struct({
  id: Rule.RuleId,
  seq: Schema.FiniteFromString,
  owner: Rule.OwnerKind,
  team_id: Schema.NullOr(Team.TeamId),
  user_id: Schema.NullOr(Session.UserId),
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
    owner,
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
  readonly tag: string | null;
  readonly connection_name: string | null;
};

const isUniqueViolationReason = Schema.is(SqlError.UniqueViolation);

/** Whether the database refused a row that the unique index or constraint `constraint` already has. */
const isUniqueViolation = (error: SqlError.SqlError, constraint: string): boolean =>
  isUniqueViolationReason(error.reason) && error.reason.constraint === constraint;

const Id = Schema.Struct({ id: Schema.String });
const decodeIds = Schema.decodeUnknownEffect(Schema.Array(Id));
const decodeRuleIds = Schema.decodeUnknownEffect(Schema.Array(Schema.Struct({ id: Rule.RuleId })));
const decodeRewrites = Schema.decodeUnknownEffect(
  Schema.Array(Schema.Struct({ id: Schema.String, conditions: Schema.String })),
);

const count = (rows: ReadonlyArray<unknown>) => rows.length;

export const makeRuleStore = Effect.fn("makeRuleStore")(function* () {
  const sql = yield* SqlClient.SqlClient;

  const target = sql.literal(itemJson("t.resource_id", "t.bundle_id", "t.tag", "t.connection_name"));
  const selectRules = sql`
    SELECT id, seq::text AS seq, owner, team_id, user_id, conditions, mode, tighten, expires_at,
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

  const upsert = Effect.fn("RuleStore.upsert")(function* (
    rule: RuleColumns & { readonly id: string; readonly organizationId: Session.OrganizationId },
  ) {
    const conditions = yield* encodeConditionsJson(rule.conditions);
    const tighten = yield* encodeTightenJson(rule.tighten);
    // One rule per owner, conditions, mode and expiry (`rules_unique_scope`): a rule like one that exists
    // adds its targets to it, its tightenings over the existing ones. The conflict locks the existing row until
    // its targets are written, so replicas creating the same rule at once take turns.
    const upserted = yield* decodeRuleIds(
      yield* sql`
        INSERT INTO rules (id, organization_id, owner, team_id, user_id, conditions, mode, tighten, expires_at)
        VALUES (
          ${rule.id}, ${rule.organizationId}, ${Rule.ownerKindOf(rule.owner)}, ${teamOf(rule.owner)}, ${rule.userId},
          ${conditions}::jsonb, ${rule.mode}, ${tighten}::jsonb, ${expiresColumn(rule.expiresAt)}
        )
        ON CONFLICT (organization_id, owner, team_id, user_id, (md5(conditions::text)), mode, expires_at)
        DO UPDATE SET tighten = rules.tighten || excluded.tighten
        RETURNING id
      `,
    );
    const ruleId = upserted[0]?.id;
    if (ruleId === undefined) {
      return yield* Effect.die("A rule upsert answered no row");
    }
    return ruleId;
  }, Database.failsAs("RuleStore.upsert"));

  const update = Effect.fn("RuleStore.update")(function* (rule: RuleKey & RuleColumns) {
    const { organizationId, ruleId } = rule;
    const conditions = yield* encodeConditionsJson(rule.conditions);
    const tighten = yield* encodeTightenJson(rule.tighten);
    const owner = Rule.ownerKindOf(rule.owner);
    const teamId = teamOf(rule.owner);
    const expires = expiresColumn(rule.expiresAt);
    yield* sql
      .withTransaction(
        sql`
          UPDATE rules
          SET owner = ${owner}, team_id = ${teamId}, user_id = ${rule.userId},
              conditions = ${conditions}::jsonb, mode = ${rule.mode},
              tighten = ${tighten}::jsonb, expires_at = ${expires}
          WHERE organization_id = ${organizationId} AND id = ${ruleId}
        `,
      )
      .pipe(
        // Rules stay one per owner, conditions, mode and expiry: a change making this one another's twin is
        // refused, naming the twin.
        Effect.catchTag("SqlError", (error) =>
          Effect.gen(function* () {
            if (!isUniqueViolation(error, "rules_unique_scope")) {
              return yield* error;
            }
            const twin = yield* decodeIds(
              yield* sql`
                SELECT id FROM rules
                WHERE organization_id = ${organizationId} AND id <> ${ruleId} AND owner = ${owner}
                  AND team_id IS NOT DISTINCT FROM ${teamId} AND user_id IS NOT DISTINCT FROM ${rule.userId}
                  AND conditions = ${conditions}::jsonb AND mode = ${rule.mode}
                  AND expires_at IS NOT DISTINCT FROM ${expires}
              `,
            );
            return yield* new RuleScopeTaken({ ruleId, twinId: twin[0]?.id ?? null });
          }),
        ),
      );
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
        tag: columns.tag,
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
        AND NOT EXISTS (SELECT 1 FROM rule_targets t WHERE t.rule_id = r.id)
    `;
  }, Database.failsAs("RuleStore.deleteEmptyIn"));

  const deleteOwnedBy = Effect.fn("RuleStore.deleteOwnedBy")(function* (owner: {
    readonly organizationId: Session.OrganizationId;
    readonly userId: Session.UserId;
  }) {
    yield* sql`DELETE FROM rules WHERE organization_id = ${owner.organizationId} AND user_id = ${owner.userId}`;
  }, Database.failsAs("RuleStore.deleteOwnedBy"));

  /**
   * Gives each of the user's rules whose tags condition holds `tag` the conditions without it. Rules stay one per
   * owner, conditions, mode and expiry (`rules_unique_scope`): a rule whose new conditions another one already has merges
   * into it, which takes the targets it lacks (after its own, in their lists) and the tightenings it has none of.
   */
  const dropClientTag = Effect.fn("RuleStore.dropClientTag")(function* ({
    userId,
    tag,
  }: {
    readonly userId: Session.UserId;
    readonly tag: string;
  }) {
    // Dropping the client's tag from a `client` group of only it would widen the rule to every client.
    yield* sql`
      DELETE FROM rules
      WHERE user_id = ${userId} AND conditions -> 'tags' ? ${tag}::text
        AND NOT EXISTS (
          SELECT 1 FROM jsonb_array_elements_text(conditions -> 'tags') other
          WHERE other LIKE 'client:%' AND other <> ${tag}::text
        )
    `;
    const rules = yield* decodeRewrites(
      yield* sql`
        SELECT id, (jsonb_set(conditions, '{tags}', (conditions -> 'tags') - ${tag}::text))::text AS conditions
        FROM rules
        WHERE user_id = ${userId} AND conditions -> 'tags' ? ${tag}::text
        ORDER BY seq
        FOR UPDATE
      `,
    );
    for (const rule of rules) {
      const twins = yield* decodeIds(
        yield* sql`
          SELECT twin.id FROM rules twin JOIN rules rule ON rule.id = ${rule.id}
          WHERE twin.id <> rule.id AND twin.organization_id = rule.organization_id AND twin.owner = rule.owner
            AND twin.team_id IS NOT DISTINCT FROM rule.team_id AND twin.user_id IS NOT DISTINCT FROM rule.user_id
            AND twin.conditions = ${rule.conditions}::jsonb AND twin.mode = rule.mode
            AND twin.expires_at IS NOT DISTINCT FROM rule.expires_at
          FOR UPDATE OF twin
        `,
      );
      const twin = twins[0];
      if (twin === undefined) {
        yield* sql`UPDATE rules SET conditions = ${rule.conditions}::jsonb WHERE id = ${rule.id}`;
        continue;
      }
      yield* sql`
        INSERT INTO rule_targets (organization_id, rule_id, list, position, resource_id, connection_name, bundle_id, tag)
        SELECT source.organization_id, ${twin.id}, source.list,
               (SELECT coalesce(max(position), -1) FROM rule_targets WHERE rule_id = ${twin.id})
                 + (row_number() OVER (ORDER BY source.position))::integer,
               source.resource_id, source.connection_name, source.bundle_id, source.tag
        FROM rule_targets source
        WHERE source.rule_id = ${rule.id} AND NOT EXISTS (
          SELECT 1 FROM rule_targets kept
          WHERE kept.rule_id = ${twin.id} AND kept.resource_id IS NOT DISTINCT FROM source.resource_id
            AND kept.bundle_id IS NOT DISTINCT FROM source.bundle_id AND kept.tag IS NOT DISTINCT FROM source.tag
            AND kept.connection_name IS NOT DISTINCT FROM source.connection_name
        )
      `;
      yield* sql`
        UPDATE rules SET tighten = (SELECT tighten FROM rules r WHERE id = ${rule.id}) || rules.tighten
        WHERE id = ${twin.id}
      `;
      yield* sql`DELETE FROM rules WHERE id = ${rule.id}`;
    }
  }, Database.failsAs("RuleStore.dropClientTag"));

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
      WHERE NOT EXISTS (SELECT 1 FROM rule_targets t WHERE t.rule_id = r.id)
      RETURNING id
    `,
    count,
  ).pipe(Database.failsAs("RuleStore.deleteEmpty"), Effect.withSpan("RuleStore.deleteEmpty"));

  return RuleStore.of({
    list,
    listPeople,
    find,
    lock,
    upsert,
    update,
    replaceTargets,
    delete: remove,
    deleteEmptyIn,
    deleteOwnedBy,
    dropClientTag,
    deleteExpired,
    deleteDeparted,
    deleteEmpty,
  });
});

export const RuleStoreLive = Layer.effect(RuleStore, makeRuleStore());
