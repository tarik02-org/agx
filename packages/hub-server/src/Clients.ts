/**
 * Each user's clients and their credentials: the API tokens made for a client, and the OAuth grants a harness got when
 * the user signed it in for one on the consent page (Better Auth's consents, tokens and refresh tokens, with the client
 * as their reference ID; see `Auth`). A client decides what its sessions get (context tags, tool loading, manage
 * permission); its credentials only prove who is asking.
 */
import * as Client from "@agx-hub/domain/Client";
import * as ContextTag from "@agx-hub/domain/ContextTag";
import * as Organization from "@agx-hub/domain/Organization";
import * as Resource from "@agx-hub/domain/Resource";
import * as Session from "@agx-hub/domain/Session";
import * as Context from "effect/Context";
import * as Digest from "effect/crypto/Digest";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import * as SqlSchema from "effect/sql/SqlSchema";
import type * as Statement from "effect/sql/Statement";
import type * as Database from "./Database.ts";
import * as RandomId from "./RandomId.ts";

type Failure = Database.Failure;

/** Every API token secret starts with this, so the MCP endpoint tells them from OAuth access tokens. */
export const secretPrefix = "agxh_";

/** How many leading characters of a secret are kept in the clear to recognise it by. */
const shownLength = secretPrefix.length + 6;

const TagsJson = Schema.fromJsonString(Resource.Tags);

/** Tags as stored: each once, sorted, as JSON. */
const encodeTags = (tags: ReadonlyArray<string>) =>
  Schema.encodeEffect(TagsJson)([...new Set(tags)].toSorted()).pipe(Effect.orDie);

/** A row of `clients`, with its credentials. */
const ClientRow = Schema.Struct({
  id: Client.ClientId,
  organization_id: Session.OrganizationId,
  slug: Client.ClientSlug,
  name: Schema.String,
  tags: Schema.Array(Resource.Tag),
  tool_loading: Client.ToolLoading,
  manage: Schema.Boolean,
  created_at: Schema.DateTimeUtcFromDate,
  api_tokens: Schema.Array(
    Schema.Struct({
      id: Client.ApiTokenId,
      name: Schema.String,
      prefix: Schema.String,
      created_at: Schema.DateTimeUtcFromString,
      last_used_at: Schema.NullOr(Schema.DateTimeUtcFromString),
    }),
  ),
  oauth_grants: Schema.Array(
    Schema.Struct({ oauth_client_id: Schema.String, oauth_client_name: Schema.NullOr(Schema.String) }),
  ),
});
type ClientRow = typeof ClientRow.Type;

const toClient = (row: ClientRow): Client.Client => ({
  id: row.id,
  slug: row.slug,
  name: row.name,
  tags: row.tags,
  toolLoading: row.tool_loading,
  manage: row.manage,
  apiTokens: row.api_tokens.map((token) => ({
    id: token.id,
    name: token.name,
    prefix: token.prefix,
    createdAt: token.created_at,
    lastUsedAt: token.last_used_at,
  })),
  oauthGrants: row.oauth_grants.map((grant) => ({
    oauthClientId: grant.oauth_client_id,
    oauthClientName: grant.oauth_client_name ?? grant.oauth_client_id,
  })),
  createdAt: row.created_at,
});

/**
 * What a session needs of its client: whose it is, where it acts, and what it gets. Read whenever a credential
 * authenticates, so a change to the client counts from the next request.
 */
export const Settings = Schema.Struct({
  id: Client.ClientId,
  slug: Client.ClientSlug,
  name: Schema.String,
  tags: Schema.Array(Resource.Tag),
  toolLoading: Client.ToolLoading,
  manage: Schema.Boolean,
});
export interface Settings extends Schema.Schema.Type<typeof Settings> {}

/** Who presented a valid API token. */
export interface Holder {
  readonly tokenId: Client.ApiTokenId;
  readonly userId: Session.UserId;
  readonly client: Settings;
  /** The client's organization, which the token acts in. */
  readonly organizationId: Session.OrganizationId;
}

/** The clients of each user. Every operation is scoped to the user it is given, so IDs never cross users. */
export class Clients extends Context.Service<
  Clients,
  {
    readonly list: (userId: Session.UserId) => Effect.Effect<ReadonlyArray<Client.Client>, Failure>;
    readonly get: (
      userId: Session.UserId,
      clientId: Client.ClientId,
    ) => Effect.Effect<Client.Client, Client.ClientNotFound | Failure>;
    /**
     * Creates a client in `organizationId`, the organization the user acts in; its credentials act there. A user in no
     * organization (`null`) has nowhere for one to act.
     */
    readonly create: (
      userId: Session.UserId,
      request: Client.CreateClient,
      organizationId: Session.OrganizationId | null,
    ) => Effect.Effect<Client.Client, Client.ClientNameTaken | Organization.NoOrganization | Failure>;
    /** Changes what `request` gives; the slug, and so every rule naming the client, stays. */
    readonly update: (
      userId: Session.UserId,
      clientId: Client.ClientId,
      request: Client.UpdateClient,
    ) => Effect.Effect<Client.Client, Client.ClientNotFound | Client.ClientNameTaken | Failure>;
    /**
     * Deletes the client with every credential of it, and takes it out of the user's rules' tag conditions; a rule
     * that named only this client goes too.
     */
    readonly remove: (
      userId: Session.UserId,
      clientId: Client.ClientId,
    ) => Effect.Effect<void, Client.ClientNotFound | Failure>;
    /**
     * Deletes the user's clients in the organization with every credential of them, for a member leaving it: nothing
     * of theirs keeps acting there, nor comes back should they be invited again.
     */
    readonly removeAllIn: (
      userId: Session.UserId,
      organizationId: Session.OrganizationId,
    ) => Effect.Effect<void, Failure>;
    /** The client a new credential belongs to: the chosen one, or one created by name in `organizationId`. */
    readonly resolve: (
      userId: Session.UserId,
      choice: Client.ClientChoice,
      organizationId: Session.OrganizationId | null,
    ) => Effect.Effect<
      Client.Client,
      Client.ClientNotFound | Client.ClientNameTaken | Organization.NoOrganization | Failure
    >;
    readonly createApiToken: (
      userId: Session.UserId,
      clientId: Client.ClientId,
      request: Client.CreateApiToken,
    ) => Effect.Effect<Client.CreatedApiToken, Client.ClientNotFound | Failure>;
    /** Deletes the token, and with it the contexts of its sessions. */
    readonly revokeApiToken: (
      userId: Session.UserId,
      clientId: Client.ClientId,
      tokenId: Client.ApiTokenId,
    ) => Effect.Effect<void, Client.ClientNotFound | Client.ApiTokenNotFound | Failure>;
    /** Deletes an OAuth client's grant for the client: its consent and tokens, and the contexts of its sessions. */
    readonly revokeOAuthGrant: (
      userId: Session.UserId,
      clientId: Client.ClientId,
      oauthClientId: string,
    ) => Effect.Effect<void, Client.ClientNotFound | Client.OAuthGrantNotFound | Failure>;
    /** The holder of a token with this secret, recording that it was used. */
    readonly authenticate: (secret: string) => Effect.Effect<Option.Option<Holder>, Failure>;
  }
>()("@agx-hub/server/Clients") {}

/**
 * Deletes the grants OAuth clients hold for a user's client in Better Auth's tables (consents and tokens) and the
 * contexts of their sessions: every OAuth client's, or `oauthClientId`'s. Answers the consents deleted.
 */
const deleteGrants = (sql: SqlClient.SqlClient, userId: string, clientId: string, oauthClientId?: string) =>
  Effect.gen(function* () {
    const oauthClient = oauthClientId === undefined ? sql`` : sql`AND client_id = ${oauthClientId}`;
    const which = sql`user_id = ${userId} AND reference_id = ${clientId} ${oauthClient}`;
    yield* sql`DELETE FROM oauth_access_tokens WHERE ${which}`;
    yield* sql`DELETE FROM oauth_refresh_tokens WHERE ${which}`;
    yield* sql`
      DELETE FROM mcp_contexts
      WHERE credential = 'oauth' AND user_id = ${userId} AND client_id = ${clientId}
        ${oauthClientId === undefined ? sql`` : sql`AND oauth_client_id = ${oauthClientId}`}
    `;
    return yield* sql<{ id: string }>`DELETE FROM oauth_consents WHERE ${which} RETURNING id`;
  });

/**
 * Deletes a user's client, revoking every credential of it: its OAuth grants, which record the client as their Better
 * Auth reference ID (see `Auth`), and, by cascade, its API tokens, contexts and approvals.
 */
export const deleteClient = (sql: SqlClient.SqlClient, userId: string, clientId: string) =>
  Effect.gen(function* () {
    yield* deleteGrants(sql, userId, clientId);
    yield* sql`DELETE FROM clients WHERE id = ${clientId}`;
  });

export const make = Effect.fn("Clients.make")(function* () {
  const sql = yield* SqlClient.SqlClient;
  const random = yield* SecureRandom.SecureRandom;
  const digest = yield* Digest.Digest;

  const hash = (secret: string) => digest.digestHex(Digest.sha256, new TextEncoder().encode(secret));

  const selectClients = sql`
    SELECT c.id, c.organization_id, c.slug, c.name, c.tags, c.tool_loading, c.manage, c.created_at,
           coalesce((
             SELECT jsonb_agg(jsonb_build_object(
                      'id', t.id, 'name', t.name, 'prefix', t.prefix, 'created_at', t.created_at,
                      'last_used_at', t.last_used_at
                    ) ORDER BY t.created_at DESC)
             FROM api_tokens t WHERE t.client_id = c.id
           ), '[]'::jsonb) AS api_tokens,
           coalesce((
             SELECT jsonb_agg(jsonb_build_object('oauth_client_id', g.client_id, 'oauth_client_name', o.name)
                              ORDER BY lower(coalesce(o.name, g.client_id)))
             FROM oauth_consents g LEFT JOIN oauth_clients o ON o.client_id = g.client_id
             WHERE g.reference_id = c.id AND g.user_id = c.user_id
           ), '[]'::jsonb) AS oauth_grants
    FROM clients c
  `;

  const findAll = SqlSchema.findAll({
    Request: Session.UserId,
    Result: ClientRow,
    execute: (userId) => sql`${selectClients} WHERE c.user_id = ${userId} ORDER BY lower(c.name), c.created_at`,
  });

  const findOne = SqlSchema.findOneOption({
    Request: Schema.Struct({ userId: Session.UserId, clientId: Client.ClientId }),
    Result: ClientRow,
    execute: ({ userId, clientId }) => sql`${selectClients} WHERE c.user_id = ${userId} AND c.id = ${clientId}`,
  });

  /**
   * Gives each of the user's rules whose tags condition holds `tag` the conditions `next` computes from its own, in
   * the caller's transaction. Rules stay one per owner, conditions, action, mode and expiry (`rules_unique_scope`):
   * a rule whose new conditions another one already has merges into it, which takes the targets it lacks (after its
   * own) and the tightenings it has none of.
   */
  const rewriteConditions = Effect.fn("Clients.rewriteConditions")(function* (
    userId: Session.UserId,
    tag: string,
    next: Statement.Fragment,
  ) {
    const rules = yield* sql<{ id: string; conditions: string }>`
      SELECT id, (${next})::text AS conditions FROM rules
      WHERE user_id = ${userId} AND conditions -> 'tags' ? ${tag}::text
      ORDER BY seq
      FOR UPDATE
    `;
    for (const rule of rules) {
      const twins = yield* sql<{ id: string }>`
        SELECT twin.id FROM rules twin JOIN rules rule ON rule.id = ${rule.id}
        WHERE twin.id <> rule.id AND twin.organization_id = rule.organization_id AND twin.owner = rule.owner
          AND twin.team_id IS NOT DISTINCT FROM rule.team_id AND twin.user_id IS NOT DISTINCT FROM rule.user_id
          AND twin.conditions = ${rule.conditions}::jsonb AND twin.action = rule.action AND twin.mode = rule.mode
          AND twin.expires_at IS NOT DISTINCT FROM rule.expires_at
        FOR UPDATE OF twin
      `;
      const twin = twins[0];
      if (twin === undefined) {
        yield* sql`UPDATE rules SET conditions = ${rule.conditions}::jsonb WHERE id = ${rule.id}`;
        continue;
      }
      yield* sql`
        INSERT INTO rule_targets (organization_id, rule_id, position, resource_id, connection_name, bundle_id, tag)
        SELECT source.organization_id, ${twin.id},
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
  });

  const list = Effect.fn("Clients.list")(function* (userId: Session.UserId) {
    return (yield* findAll(userId)).map(toClient);
  });

  const get = Effect.fn("Clients.get")(function* (userId: Session.UserId, clientId: Client.ClientId) {
    const found = yield* findOne({ userId, clientId });
    if (Option.isNone(found)) {
      return yield* new Client.ClientNotFound({ clientId });
    }
    return toClient(found.value);
  });

  const create = Effect.fn("Clients.create")(function* (
    userId: Session.UserId,
    request: Client.CreateClient,
    organizationId: Session.OrganizationId | null,
  ) {
    if (organizationId === null) {
      return yield* new Organization.NoOrganization({ message: "Join an organization before adding a client" });
    }
    const id = yield* RandomId.make("cli_").pipe(Effect.provideService(SecureRandom.SecureRandom, random));
    // One client per name and per slug: two names that make one slug would share the client's context tag.
    const inserted = yield* sql<{ id: string }>`
      INSERT INTO clients (id, organization_id, user_id, slug, name, tags, tool_loading, manage)
      VALUES (${id}, ${organizationId}, ${userId}, ${Resource.slugify(request.name)}, ${request.name},
              ${yield* encodeTags(request.tags ?? [])}::jsonb, ${request.toolLoading ?? "native"},
              ${request.manage ?? false})
      ON CONFLICT DO NOTHING
      RETURNING id
    `;
    if (inserted.length === 0) {
      return yield* new Client.ClientNameTaken({ clientName: request.name });
    }
    // SAFETY: the ID was generated above in the `ClientId` format.
    return yield* get(userId, id as Client.ClientId).pipe(Effect.orDie);
  });

  const update = Effect.fn("Clients.update")(function* (
    userId: Session.UserId,
    clientId: Client.ClientId,
    request: Client.UpdateClient,
  ) {
    const current = yield* get(userId, clientId);
    const name = request.name ?? current.name;
    const updated = yield* sql<{ id: string }>`
      UPDATE clients
      SET name = ${name}, tags = ${yield* encodeTags(request.tags ?? current.tags)}::jsonb,
          tool_loading = ${request.toolLoading ?? current.toolLoading}, manage = ${request.manage ?? current.manage}
      WHERE user_id = ${userId} AND id = ${clientId}
        AND NOT EXISTS (
          SELECT 1 FROM clients other
          WHERE other.user_id = ${userId} AND lower(other.name) = lower(${name}) AND other.id <> ${clientId}
        )
      RETURNING id
    `;
    if (updated.length === 0) {
      return yield* new Client.ClientNameTaken({ clientName: name });
    }
    return yield* get(userId, clientId);
  });

  const remove = Effect.fn("Clients.remove")(function* (userId: Session.UserId, clientId: Client.ClientId) {
    const client = yield* get(userId, clientId);
    yield* sql.withTransaction(
      Effect.gen(function* () {
        const tag = ContextTag.client(client.slug);
        // Dropping the client's tag from a `client` group of only it would widen the rule to every client.
        yield* sql`
          DELETE FROM rules
          WHERE user_id = ${userId} AND conditions -> 'tags' ? ${tag}::text
            AND NOT EXISTS (
              SELECT 1 FROM jsonb_array_elements_text(conditions -> 'tags') other
              WHERE other LIKE 'client:%' AND other <> ${tag}::text
            )
        `;
        yield* rewriteConditions(
          userId,
          tag,
          sql`jsonb_set(conditions, '{tags}', (conditions -> 'tags') - ${tag}::text)`,
        );
        yield* deleteClient(sql, userId, clientId);
      }),
    );
  });

  const removeAllIn = Effect.fn("Clients.removeAllIn")(function* (
    userId: Session.UserId,
    organizationId: Session.OrganizationId,
  ) {
    yield* sql.withTransaction(
      Effect.gen(function* () {
        const rows = yield* sql<{ id: string }>`
          SELECT id FROM clients WHERE user_id = ${userId} AND organization_id = ${organizationId}
        `;
        yield* Effect.forEach(rows, (row) => deleteClient(sql, userId, row.id), { discard: true });
      }),
    );
  });

  const resolve = (
    userId: Session.UserId,
    choice: Client.ClientChoice,
    organizationId: Session.OrganizationId | null,
  ) =>
    Client.ClientChoice.match(choice, {
      Existing: ({ clientId }) => get(userId, clientId),
      New: ({ name }) => create(userId, { name }, organizationId),
    });

  const createApiToken = Effect.fn("Clients.createApiToken")(function* (
    userId: Session.UserId,
    clientId: Client.ClientId,
    request: Client.CreateApiToken,
  ) {
    yield* get(userId, clientId);
    const [id, secret] = yield* Effect.all([RandomId.make("tok_"), RandomId.secret(secretPrefix)]).pipe(
      Effect.provideService(SecureRandom.SecureRandom, random),
    );
    const [row] = yield* sql<{ created_at: Date }>`
      INSERT INTO api_tokens (id, client_id, name, prefix, secret_hash)
      VALUES (${id}, ${clientId}, ${request.name}, ${secret.slice(0, shownLength)}, ${yield* hash(secret)})
      RETURNING created_at
    `;
    const token = (yield* get(userId, clientId)).apiTokens.find((found) => found.id === id);
    if (row === undefined || token === undefined) {
      return yield* Effect.die("An API token vanished as it was created");
    }
    return { token, secret };
  });

  const revokeApiToken = Effect.fn("Clients.revokeApiToken")(function* (
    userId: Session.UserId,
    clientId: Client.ClientId,
    tokenId: Client.ApiTokenId,
  ) {
    yield* get(userId, clientId);
    const revoked = yield* sql<{ id: string }>`
      DELETE FROM api_tokens WHERE id = ${tokenId} AND client_id = ${clientId} RETURNING id
    `;
    if (revoked.length === 0) {
      return yield* new Client.ApiTokenNotFound({ tokenId });
    }
  });

  const revokeOAuthGrant = Effect.fn("Clients.revokeOAuthGrant")(function* (
    userId: Session.UserId,
    clientId: Client.ClientId,
    oauthClientId: string,
  ) {
    yield* get(userId, clientId);
    const revoked = yield* sql.withTransaction(deleteGrants(sql, userId, clientId, oauthClientId));
    if (revoked.length === 0) {
      return yield* new Client.OAuthGrantNotFound({ oauthClientId, clientId });
    }
  });

  const findBySecretHash = SqlSchema.findOneOption({
    Request: Schema.String,
    Result: Schema.Struct({
      token_id: Client.ApiTokenId,
      user_id: Session.UserId,
      organization_id: Session.OrganizationId,
      id: Client.ClientId,
      slug: Client.ClientSlug,
      name: Schema.String,
      tags: Schema.Array(Resource.Tag),
      tool_loading: Client.ToolLoading,
      manage: Schema.Boolean,
    }),
    execute: (secretHash) => sql`
      SELECT t.id AS token_id, c.user_id, c.organization_id, c.id, c.slug, c.name, c.tags, c.tool_loading, c.manage
      FROM api_tokens t JOIN clients c ON c.id = t.client_id
      WHERE t.secret_hash = ${secretHash}
    `,
  });

  const authenticate = Effect.fn("Clients.authenticate")(function* (secret: string) {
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
      WHERE id = ${row.token_id} AND (last_used_at IS NULL OR last_used_at < now() - interval '1 minute')
    `;
    return Option.some<Holder>({
      tokenId: row.token_id,
      userId: row.user_id,
      organizationId: row.organization_id,
      client: {
        id: row.id,
        slug: row.slug,
        name: row.name,
        tags: row.tags,
        toolLoading: row.tool_loading,
        manage: row.manage,
      },
    });
  });

  return Clients.of({
    list,
    get,
    create,
    update,
    remove,
    removeAllIn,
    resolve,
    createApiToken,
    revokeApiToken,
    revokeOAuthGrant,
    authenticate,
  });
});

export const layer: Layer.Layer<Clients, never, SqlClient.SqlClient> = Layer.effect(Clients, make()).pipe(
  Layer.provide(Digest.layerWebCrypto),
  Layer.provide(SecureRandom.layerWebCrypto),
);
