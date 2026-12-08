import { ContextTag, Machine, Organization, Resource, Session } from "@agx-hub/domain";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import * as SqlSchema from "effect/sql/SqlSchema";
import type * as Statement from "effect/sql/Statement";
import * as ContextKeys from "./ContextKeys.ts";
import type * as Database from "./Database.ts";
import * as Live from "./Live.ts";
import * as RandomId from "./RandomId.ts";

type Failure = Database.Failure;

/** A row of `machines`. */
const MachineRow = Schema.Struct({
  id: Machine.MachineId,
  name: Schema.String,
  tags: Schema.Array(Resource.Tag),
  created_at: Schema.DateTimeUtcFromDate,
});

const toMachine = (row: typeof MachineRow.Type): Machine.Machine => ({
  id: row.id,
  name: row.name,
  tags: row.tags,
  createdAt: row.created_at,
});

const TagsJson = Schema.fromJsonString(Resource.Tags);

/** The machines of each user. Every operation is scoped to the user it is given, so IDs never cross users. */
export class Machines extends Context.Service<
  Machines,
  {
    readonly list: (userId: Session.UserId) => Effect.Effect<ReadonlyArray<Machine.Machine>, Failure>;
    readonly get: (
      userId: Session.UserId,
      machineId: Machine.MachineId,
    ) => Effect.Effect<Machine.Machine, Machine.MachineNotFound | Failure>;
    /**
     * Creates a machine in `organizationId`, the organization the user acts in; its credentials act there. A user in
     * no organization (`null`) has nowhere for one to act.
     */
    readonly create: (
      userId: Session.UserId,
      name: string,
      organizationId: Session.OrganizationId | null,
    ) => Effect.Effect<Machine.Machine, Machine.MachineNameTaken | Organization.NoOrganization | Failure>;
    /** Renames the machine or replaces its tags, whichever `request` gives. */
    readonly update: (
      userId: Session.UserId,
      machineId: Machine.MachineId,
      request: Machine.UpdateMachine,
    ) => Effect.Effect<Machine.Machine, Machine.MachineNotFound | Machine.MachineNameTaken | Failure>;
    /**
     * Deletes the machine with every credential bound to it (its API tokens and its OAuth grants), and takes it out
     * of the user's rules' machine conditions; a rule that named only this machine goes too.
     */
    readonly remove: (
      userId: Session.UserId,
      machineId: Machine.MachineId,
    ) => Effect.Effect<void, Machine.MachineNotFound | Failure>;
    /**
     * Deletes the user's machines in the organization with every credential bound to them, for a member leaving it:
     * nothing of theirs keeps acting there, nor comes back should they be invited again. Their rules there go anyway.
     */
    readonly removeAllIn: (
      userId: Session.UserId,
      organizationId: Session.OrganizationId,
    ) => Effect.Effect<void, Failure>;
    /**
     * The machine a new credential is bound to: the chosen one (in whichever organization it was created), or one
     * created by name in `organizationId`.
     */
    readonly resolve: (
      userId: Session.UserId,
      choice: Machine.MachineChoice,
      organizationId: Session.OrganizationId | null,
    ) => Effect.Effect<
      Machine.Machine,
      Machine.MachineNotFound | Machine.MachineNameTaken | Organization.NoOrganization | Failure
    >;
  }
>()("@agx-hub/server/Machines") {}

/**
 * Deletes a user's machine, revoking every credential bound to it: the contexts of its credentials first, while its
 * tokens still name it, then its OAuth grants, which record the machine as their Better Auth reference ID (see
 * `Auth`), and its API tokens, revoked when it was deleted. Its grant settings and approvals stay with it, unused,
 * until the cleanup worker removes it for good.
 */
export const softDelete = (sql: SqlClient.SqlClient, userId: string, machineId: string) =>
  Effect.gen(function* () {
    yield* ContextKeys.forgetMachine(sql, userId, machineId);
    yield* sql`DELETE FROM oauth_access_tokens WHERE user_id = ${userId} AND reference_id = ${machineId}`;
    yield* sql`DELETE FROM oauth_refresh_tokens WHERE user_id = ${userId} AND reference_id = ${machineId}`;
    yield* sql`DELETE FROM oauth_consents WHERE user_id = ${userId} AND reference_id = ${machineId}`;
    yield* sql`UPDATE api_tokens SET revoked_at = now() WHERE machine_id = ${machineId} AND revoked_at IS NULL`;
    yield* sql`UPDATE machines SET deleted_at = now() WHERE id = ${machineId} AND deleted_at IS NULL`;
  });

export const make = Effect.fn("Machines.make")(function* () {
  const sql = yield* SqlClient.SqlClient;
  const random = yield* SecureRandom.SecureRandom;

  const findAll = SqlSchema.findAll({
    Request: Session.UserId,
    Result: MachineRow,
    execute: (userId) =>
      sql`
        SELECT id, name, tags, created_at FROM ${sql.literal(Live.machines)} m
        WHERE user_id = ${userId} ORDER BY lower(name), created_at
      `,
  });

  const findOne = SqlSchema.findOneOption({
    Request: Schema.Struct({ userId: Session.UserId, machineId: Machine.MachineId }),
    Result: MachineRow,
    execute: ({ userId, machineId }) =>
      sql`SELECT id, name, tags, created_at FROM ${sql.literal(Live.machines)} m WHERE user_id = ${userId} AND id = ${machineId}`,
  });

  const insert = SqlSchema.findOneOption({
    Request: Schema.Struct({
      id: Schema.String,
      userId: Session.UserId,
      name: Schema.String,
      organizationId: Session.OrganizationId,
    }),
    Result: MachineRow,
    execute: ({ id, userId, name, organizationId }) => sql`
      INSERT INTO machines (id, user_id, name, organization_id) VALUES (${id}, ${userId}, ${name}, ${organizationId})
      ON CONFLICT DO NOTHING
      RETURNING id, name, tags, created_at
    `,
  });

  const updateRow = SqlSchema.findOneOption({
    Request: Schema.Struct({
      userId: Session.UserId,
      machineId: Machine.MachineId,
      name: Schema.String,
      tags: Schema.String,
    }),
    Result: MachineRow,
    execute: ({ userId, machineId, name, tags }) => sql`
      UPDATE machines SET name = ${name}, tags = ${tags}::jsonb
      WHERE user_id = ${userId} AND id = ${machineId} AND deleted_at IS NULL
        AND NOT EXISTS (
          SELECT 1 FROM ${sql.literal(Live.machines)} other
          WHERE other.user_id = ${userId} AND lower(other.name) = lower(${name}) AND other.id <> ${machineId}
        )
      RETURNING id, name, tags, created_at
    `,
  });

  /**
   * Gives each of the user's rules whose tags condition holds `tag` the conditions `next` computes from its own, in
   * the caller's transaction. Rules stay one per owner, conditions, action, mode and expiry (`rules_unique_scope`):
   * a rule whose new conditions another one already has merges into it, which takes the targets it lacks (after its
   * own) and the tightenings it has none of.
   */
  const rewriteConditions = Effect.fn("Machines.rewriteConditions")(function* (
    userId: Session.UserId,
    tag: string,
    next: Statement.Fragment,
  ) {
    const rules = yield* sql<{ id: string; conditions: string }>`
      SELECT id, (${next})::text AS conditions FROM ${sql.literal(Live.rules)} rules
      WHERE user_id = ${userId} AND conditions -> 'tags' ? ${tag}::text
      ORDER BY seq
      FOR UPDATE
    `;
    for (const rule of rules) {
      const twins = yield* sql<{ id: string }>`
        SELECT twin.id FROM ${sql.literal(Live.rules)} twin JOIN ${sql.literal(Live.rules)} rule ON rule.id = ${rule.id}
        WHERE twin.id <> rule.id AND twin.organization_id = rule.organization_id AND twin.owner = rule.owner
          AND twin.team_id IS NOT DISTINCT FROM rule.team_id AND twin.user_id IS NOT DISTINCT FROM rule.user_id
          AND twin.conditions = ${rule.conditions}::jsonb AND twin.action = rule.action AND twin.mode = rule.mode
          AND twin.expires_at IS NOT DISTINCT FROM rule.expires_at
        FOR UPDATE OF twin
      `;
      const twin = twins[0];
      if (twin === undefined) {
        yield* sql`UPDATE rules SET conditions = ${rule.conditions}::jsonb WHERE id = ${rule.id} AND deleted_at IS NULL`;
        continue;
      }
      // Every target moves, those naming a deleted resource or bundle too: the rule they were in is deleted.
      yield* sql`
        INSERT INTO rule_targets
          (organization_id, rule_id, position, resource_id, resource_key, bundle_id, bundle_key, tag, connection_name)
        SELECT source.organization_id, ${twin.id},
               (SELECT coalesce(max(position), -1) FROM rule_targets /* deleted rows too */ WHERE rule_id = ${twin.id})
                 + (row_number() OVER (ORDER BY source.position))::integer,
               source.resource_id, source.resource_key, source.bundle_id, source.bundle_key, source.tag,
               source.connection_name
        FROM rule_targets /* deleted rows too */ source
        WHERE source.rule_id = ${rule.id} AND NOT EXISTS (
          SELECT 1 FROM rule_targets /* deleted rows too */ kept
          WHERE kept.rule_id = ${twin.id} AND kept.resource_key IS NOT DISTINCT FROM source.resource_key
            AND kept.bundle_key IS NOT DISTINCT FROM source.bundle_key AND kept.tag IS NOT DISTINCT FROM source.tag
            AND kept.connection_name IS NOT DISTINCT FROM source.connection_name
        )
      `;
      yield* sql`
        UPDATE rules SET tighten = (SELECT tighten FROM ${sql.literal(Live.rules)} r WHERE id = ${rule.id}) || rules.tighten
        WHERE id = ${twin.id} AND deleted_at IS NULL
      `;
      yield* sql`UPDATE rules SET deleted_at = now() WHERE id = ${rule.id} AND deleted_at IS NULL`;
    }
  });

  /**
   * A machine's user's own rules follow its new name: their `machine:<old>` tag becomes `machine:<new>`. Org and team
   * rules match every member's machines of a name, so they stay.
   */
  const renameInRules = Effect.fn("Machines.renameInRules")(function* (
    userId: Session.UserId,
    from: string,
    to: string,
  ) {
    const [old] = ContextTag.ofMachine({ name: from, tags: [] });
    const [next] = ContextTag.ofMachine({ name: to, tags: [] });
    if (old === undefined || next === undefined || old === next) {
      return;
    }
    yield* rewriteConditions(
      userId,
      old,
      sql`
        jsonb_set(conditions, '{tags}', (
          SELECT jsonb_agg(tag ORDER BY tag)
          FROM (
            SELECT DISTINCT (CASE WHEN value = ${old}::text THEN ${next}::text ELSE value END) COLLATE "C" AS tag
            FROM jsonb_array_elements_text(conditions -> 'tags')
          ) renamed
        ))
      `,
    );
  });

  const list = Effect.fn("Machines.list")(function* (userId: Session.UserId) {
    return (yield* findAll(userId)).map(toMachine);
  });

  const get = Effect.fn("Machines.get")(function* (userId: Session.UserId, machineId: Machine.MachineId) {
    const found = yield* findOne({ userId, machineId });
    if (Option.isNone(found)) {
      return yield* new Machine.MachineNotFound({ machineId });
    }
    return toMachine(found.value);
  });

  const create = Effect.fn("Machines.create")(function* (
    userId: Session.UserId,
    name: string,
    organizationId: Session.OrganizationId | null,
  ) {
    if (organizationId === null) {
      return yield* new Organization.NoOrganization({ message: "Join an organization before adding a machine" });
    }
    const id = yield* RandomId.make("mch_").pipe(Effect.provideService(SecureRandom.SecureRandom, random));
    const created = yield* insert({ id, userId, name, organizationId });
    if (Option.isNone(created)) {
      return yield* new Machine.MachineNameTaken({ machineName: name });
    }
    return toMachine(created.value);
  });

  const update = Effect.fn("Machines.update")(function* (
    userId: Session.UserId,
    machineId: Machine.MachineId,
    request: Machine.UpdateMachine,
  ) {
    const current = yield* get(userId, machineId);
    const name = request.name ?? current.name;
    const tags = yield* Schema.encodeEffect(TagsJson)([...new Set(request.tags ?? current.tags)].toSorted());
    const updated = yield* sql.withTransaction(
      Effect.tap(updateRow({ userId, machineId, name, tags }), (row) =>
        Option.isSome(row) ? renameInRules(userId, current.name, name) : Effect.void,
      ),
    );
    if (Option.isSome(updated)) {
      return toMachine(updated.value);
    }
    yield* get(userId, machineId);
    return yield* new Machine.MachineNameTaken({ machineName: name });
  });

  const remove = Effect.fn("Machines.remove")(function* (userId: Session.UserId, machineId: Machine.MachineId) {
    const machine = yield* get(userId, machineId);
    yield* sql.withTransaction(
      Effect.gen(function* () {
        const tag = ContextTag.ofMachine({ name: machine.name, tags: [] })[0];
        if (tag !== undefined) {
          // Dropping the machine's tag from a `machine` group of only it would widen the rule to every machine.
          yield* sql`
            UPDATE rules SET deleted_at = now()
            WHERE user_id = ${userId} AND deleted_at IS NULL AND conditions -> 'tags' ? ${tag}::text
              AND NOT EXISTS (
                SELECT 1 FROM jsonb_array_elements_text(conditions -> 'tags') other
                WHERE other LIKE 'machine:%' AND other <> ${tag}::text
              )
          `;
          yield* rewriteConditions(
            userId,
            tag,
            sql`jsonb_set(conditions, '{tags}', (conditions -> 'tags') - ${tag}::text)`,
          );
        }
        yield* softDelete(sql, userId, machineId);
      }),
    );
  });

  const removeAllIn = Effect.fn("Machines.removeAllIn")(function* (
    userId: Session.UserId,
    organizationId: Session.OrganizationId,
  ) {
    yield* sql.withTransaction(
      Effect.gen(function* () {
        const rows = yield* sql<{ id: string }>`
          SELECT id FROM ${sql.literal(Live.machines)} m WHERE user_id = ${userId} AND organization_id = ${organizationId}
        `;
        yield* Effect.forEach(rows, (row) => softDelete(sql, userId, row.id), { discard: true });
      }),
    );
  });

  const resolve = (
    userId: Session.UserId,
    choice: Machine.MachineChoice,
    organizationId: Session.OrganizationId | null,
  ) =>
    Machine.MachineChoice.match(choice, {
      Existing: ({ machineId }) => get(userId, machineId),
      New: ({ name }) => create(userId, name, organizationId),
    });

  return Machines.of({ list, get, create, update, remove, removeAllIn, resolve });
});

export const layer: Layer.Layer<Machines, never, SqlClient.SqlClient> = Layer.effect(Machines, make()).pipe(
  Layer.provide(SecureRandom.layerWebCrypto),
);
