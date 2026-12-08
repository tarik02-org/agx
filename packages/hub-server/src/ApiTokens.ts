import { ApiToken, Machine, Resource, Session } from "@agx-hub/domain";
import type { Organization } from "@agx-hub/domain";
import * as Context from "effect/Context";
import * as Digest from "effect/crypto/Digest";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import * as SqlSchema from "effect/sql/SqlSchema";
import * as ContextKeys from "./ContextKeys.ts";
import * as Live from "./Live.ts";
import * as Machines from "./Machines.ts";
import * as RandomId from "./RandomId.ts";
import type * as Database from "./Database.ts";

const TagsJson = Schema.fromJsonString(Resource.Tags);

/** Tags as stored: each once, sorted, as JSON. */
const encodeTags = (tags: ReadonlyArray<string>) =>
  Schema.encodeEffect(TagsJson)([...new Set(tags)].toSorted()).pipe(Effect.orDie);

/** Every API token secret starts with this, so the MCP endpoint tells them from OAuth access tokens. */
export const secretPrefix = "bk_";

/** How many leading characters of a secret are kept in the clear to recognise it by. */
const shownLength = secretPrefix.length + 6;

const TokenRow = Schema.Struct({
  id: ApiToken.ApiTokenId,
  name: Schema.String,
  prefix: Schema.String,
  manage: Schema.Boolean,
  tool_loading: ApiToken.ToolLoading,
  tags: Schema.Array(Resource.Tag),
  created_at: Schema.DateTimeUtcFromDate,
  last_used_at: Schema.NullOr(Schema.DateTimeUtcFromDate),
  machine_id: Machine.MachineId,
  machine_name: Schema.String,
  machine_tags: Schema.Array(Resource.Tag),
  machine_created_at: Schema.DateTimeUtcFromDate,
});

const GrantRow = Schema.Struct({
  client_id: Schema.String,
  client_name: Schema.NullOr(Schema.String),
  tool_loading: ApiToken.ToolLoading,
  tags: Schema.Array(Resource.Tag),
  machine_id: Machine.MachineId,
  machine_name: Schema.String,
  machine_tags: Schema.Array(Resource.Tag),
  machine_created_at: Schema.DateTimeUtcFromDate,
});

const toGrant = (row: typeof GrantRow.Type): ApiToken.OAuthGrant => ({
  clientId: row.client_id,
  clientName: row.client_name ?? row.client_id,
  machine: { id: row.machine_id, name: row.machine_name, tags: row.machine_tags, createdAt: row.machine_created_at },
  toolLoading: row.tool_loading,
  tags: row.tags,
});

const toApiToken = (row: typeof TokenRow.Type): ApiToken.ApiToken => ({
  id: row.id,
  name: row.name,
  access: row.manage ? "manage" : "read",
  toolLoading: row.tool_loading,
  tags: row.tags,
  prefix: row.prefix,
  createdAt: row.created_at,
  lastUsedAt: row.last_used_at,
  machine: { id: row.machine_id, name: row.machine_name, tags: row.machine_tags, createdAt: row.machine_created_at },
});

/** Who presented a valid API token. */
export interface Holder {
  readonly tokenId: ApiToken.ApiTokenId;
  readonly userId: Session.UserId;
  readonly machine: Machine.Machine;
  /** The machine's organization, which the token acts in. */
  readonly organizationId: Session.OrganizationId;
  /** The token may use the management tools (`ApiToken.Access`). */
  readonly manage: boolean;
  readonly toolLoading: ApiToken.ToolLoading;
  /** The token's context tags. */
  readonly tags: ReadonlyArray<string>;
}

export class ApiTokens extends Context.Service<
  ApiTokens,
  {
    readonly list: (userId: Session.UserId) => Effect.Effect<ReadonlyArray<ApiToken.ApiToken>, Database.Failure>;
    /** Creates a token; a machine it creates by name is created in `organizationId`, the organization the user acts in. */
    readonly create: (
      userId: Session.UserId,
      request: ApiToken.CreateApiToken,
      organizationId: Session.OrganizationId | null,
    ) => Effect.Effect<
      ApiToken.CreatedApiToken,
      Machine.MachineNotFound | Machine.MachineNameTaken | Organization.NoOrganization | Database.Failure
    >;
    readonly update: (
      userId: Session.UserId,
      tokenId: ApiToken.ApiTokenId,
      request: ApiToken.UpdateApiToken,
    ) => Effect.Effect<ApiToken.ApiToken, ApiToken.ApiTokenNotFound | Database.Failure>;
    readonly revoke: (
      userId: Session.UserId,
      tokenId: ApiToken.ApiTokenId,
    ) => Effect.Effect<void, ApiToken.ApiTokenNotFound | Database.Failure>;
    /** The user's OAuth grants, one per client and machine. */
    readonly grants: (userId: Session.UserId) => Effect.Effect<ReadonlyArray<ApiToken.OAuthGrant>, Database.Failure>;
    readonly updateGrant: (
      userId: Session.UserId,
      machineId: Machine.MachineId,
      clientId: string,
      request: ApiToken.UpdateOAuthGrant,
    ) => Effect.Effect<ApiToken.OAuthGrant, ApiToken.OAuthGrantNotFound | Database.Failure>;
    /** The holder of an unrevoked token with this secret, recording that it was used. */
    readonly authenticate: (secret: string) => Effect.Effect<Option.Option<Holder>, Database.Failure>;
  }
>()("@agx-hub/server/ApiTokens") {}

export const make = Effect.fn("ApiTokens.make")(function* () {
  const sql = yield* SqlClient.SqlClient;
  const machines = yield* Machines.Machines;
  const digest = yield* Digest.Digest;
  const random = yield* SecureRandom.SecureRandom;

  const hash = (secret: string) => digest.digestHex(Digest.sha256, new TextEncoder().encode(secret));

  const selectTokens = sql`
    SELECT t.id, t.name, t.prefix, t.manage, t.tool_loading, t.tags, t.created_at, t.last_used_at,
           m.id AS machine_id, m.name AS machine_name, m.tags AS machine_tags, m.created_at AS machine_created_at
    FROM ${sql.literal(Live.apiTokens)} t JOIN ${sql.literal(Live.machines)} m ON m.id = t.machine_id
  `;

  // A grant is a consent Better Auth recorded for a client, with the machine as its reference ID (see `Auth`).
  const selectGrants = sql`
    SELECT c.client_id AS client_id, cl.name AS client_name, coalesce(s.tool_loading, 'native') AS tool_loading,
           coalesce(s.tags, '[]'::jsonb) AS tags, m.id AS machine_id, m.name AS machine_name, m.tags AS machine_tags, m.created_at AS machine_created_at
    FROM oauth_consents c
    JOIN ${sql.literal(Live.machines)} m ON m.id = c.reference_id AND m.user_id = c.user_id
    LEFT JOIN oauth_clients cl ON cl.client_id = c.client_id
    LEFT JOIN ${sql.literal(Live.grantSettings)} s
      ON s.user_id = c.user_id AND s.client_id = c.client_id AND s.machine_id = m.id
  `;

  const findGrants = SqlSchema.findAll({
    Request: Session.UserId,
    Result: GrantRow,
    execute: (userId) =>
      sql`${selectGrants} WHERE c.user_id = ${userId} ORDER BY lower(m.name), lower(coalesce(cl.name, c.client_id))`,
  });

  const findGrant = SqlSchema.findOneOption({
    Request: Schema.Struct({ userId: Session.UserId, machineId: Machine.MachineId, clientId: Schema.String }),
    Result: GrantRow,
    execute: ({ userId, machineId, clientId }) =>
      sql`${selectGrants} WHERE c.user_id = ${userId} AND m.id = ${machineId} AND c.client_id = ${clientId} LIMIT 1`,
  });

  const findAll = SqlSchema.findAll({
    Request: Session.UserId,
    Result: TokenRow,
    execute: (userId) =>
      sql`${selectTokens} WHERE t.user_id = ${userId} AND t.revoked_at IS NULL ORDER BY t.created_at DESC`,
  });

  const findById = SqlSchema.findOne({
    Request: ApiToken.ApiTokenId,
    Result: TokenRow,
    execute: (tokenId) => sql`${selectTokens} WHERE t.id = ${tokenId}`,
  });

  const findBySecretHash = SqlSchema.findOneOption({
    Request: Schema.String,
    Result: Schema.Struct({
      user_id: Session.UserId,
      organization_id: Session.OrganizationId,
      ...TokenRow.fields,
    }),
    execute: (secretHash) => sql`
      SELECT t.user_id, m.organization_id, t.id, t.name, t.prefix, t.manage, t.tool_loading, t.tags, t.created_at,
             t.last_used_at, m.id AS machine_id, m.name AS machine_name, m.tags AS machine_tags,
             m.created_at AS machine_created_at
      FROM ${sql.literal(Live.apiTokens)} t JOIN ${sql.literal(Live.machines)} m ON m.id = t.machine_id
      WHERE t.secret_hash = ${secretHash} AND t.revoked_at IS NULL
    `,
  });

  const list = Effect.fn("ApiTokens.list")(function* (userId: Session.UserId) {
    return (yield* findAll(userId)).map(toApiToken);
  });

  const create = Effect.fn("ApiTokens.create")(function* (
    userId: Session.UserId,
    request: ApiToken.CreateApiToken,
    organizationId: Session.OrganizationId | null,
  ) {
    const machine = yield* machines.resolve(userId, request.machine, organizationId);
    const [id, secret] = yield* Effect.all([RandomId.make("tok_"), RandomId.make(secretPrefix, 32)]).pipe(
      Effect.provideService(SecureRandom.SecureRandom, random),
    );
    const secretHash = yield* hash(secret);
    yield* sql`
      INSERT INTO api_tokens (id, user_id, machine_id, name, prefix, secret_hash, manage, tool_loading, tags)
      VALUES (${id}, ${userId}, ${machine.id}, ${request.name}, ${secret.slice(0, shownLength)}, ${secretHash},
              ${request.access === "manage"}, ${request.toolLoading ?? "native"},
              ${yield* encodeTags(request.tags ?? [])}::jsonb)
    `;
    // SAFETY: the ID was generated above in the `ApiTokenId` format.
    const token = toApiToken(yield* findById(id as ApiToken.ApiTokenId).pipe(Effect.orDie));
    return { token, secret };
  });

  const update = Effect.fn("ApiTokens.update")(function* (
    userId: Session.UserId,
    tokenId: ApiToken.ApiTokenId,
    request: ApiToken.UpdateApiToken,
  ) {
    const tags = request.tags === undefined ? null : yield* encodeTags(request.tags);
    const updated = yield* sql<{ id: string }>`
      UPDATE api_tokens
      SET tool_loading = coalesce(${request.toolLoading ?? null}, tool_loading), tags = coalesce(${tags}::jsonb, tags)
      WHERE id = ${tokenId} AND user_id = ${userId} AND revoked_at IS NULL
      RETURNING id
    `;
    if (updated.length === 0) {
      return yield* new ApiToken.ApiTokenNotFound({ tokenId });
    }
    return toApiToken(yield* findById(tokenId).pipe(Effect.orDie));
  });

  const grants = Effect.fn("ApiTokens.grants")(function* (userId: Session.UserId) {
    return (yield* findGrants(userId)).map(toGrant);
  });

  const updateGrant = Effect.fn("ApiTokens.updateGrant")(function* (
    userId: Session.UserId,
    machineId: Machine.MachineId,
    clientId: string,
    request: ApiToken.UpdateOAuthGrant,
  ) {
    if (Option.isNone(yield* findGrant({ userId, machineId, clientId }))) {
      return yield* new ApiToken.OAuthGrantNotFound({ clientId, machineId });
    }
    const tags = request.tags === undefined ? null : yield* encodeTags(request.tags);
    yield* sql`
      INSERT INTO oauth_grant_settings (user_id, client_id, machine_id, tool_loading, tags)
      VALUES (${userId}, ${clientId}, ${machineId}, ${request.toolLoading ?? "native"}, coalesce(${tags}::jsonb, '[]'))
      ON CONFLICT (user_id, client_id, machine_id) DO UPDATE
      SET tool_loading = coalesce(${request.toolLoading ?? null}, oauth_grant_settings.tool_loading),
          tags = coalesce(${tags}::jsonb, oauth_grant_settings.tags)
    `;
    const found = yield* findGrant({ userId, machineId, clientId });
    if (Option.isNone(found)) {
      return yield* new ApiToken.OAuthGrantNotFound({ clientId, machineId });
    }
    return toGrant(found.value);
  });

  const revoke = Effect.fn("ApiTokens.revoke")(function* (userId: Session.UserId, tokenId: ApiToken.ApiTokenId) {
    const revoked = yield* sql<{ id: string }>`
      UPDATE api_tokens SET revoked_at = now()
      WHERE id = ${tokenId} AND user_id = ${userId} AND revoked_at IS NULL
      RETURNING id
    `;
    if (revoked.length === 0) {
      return yield* new ApiToken.ApiTokenNotFound({ tokenId });
    }
    // Its contexts go at once; the cleanup worker would only catch them later.
    yield* ContextKeys.forgetToken(sql, tokenId);
  });

  const authenticate = Effect.fn("ApiTokens.authenticate")(function* (secret: string) {
    if (!secret.startsWith(secretPrefix)) {
      return Option.none<Holder>();
    }
    const found = yield* findBySecretHash(yield* hash(secret));
    if (Option.isNone(found)) {
      return Option.none<Holder>();
    }
    const row = found.value;
    // Written at most once a minute per token, so a busy harness does not write on every request.
    yield* sql`
      UPDATE api_tokens SET last_used_at = now()
      WHERE id = ${row.id} AND (last_used_at IS NULL OR last_used_at < now() - interval '1 minute')
    `;
    return Option.some<Holder>({
      tokenId: row.id,
      userId: row.user_id,
      machine: toApiToken(row).machine,
      organizationId: row.organization_id,
      manage: row.manage,
      toolLoading: row.tool_loading,
      tags: row.tags,
    });
  });

  return ApiTokens.of({ list, create, update, revoke, grants, updateGrant, authenticate });
});

export const layer: Layer.Layer<ApiTokens, never, SqlClient.SqlClient | Machines.Machines> = Layer.effect(
  ApiTokens,
  make(),
).pipe(Layer.provide(Digest.layerWebCrypto), Layer.provide(SecureRandom.layerWebCrypto));
