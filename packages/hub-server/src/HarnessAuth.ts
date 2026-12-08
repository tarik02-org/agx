import { ApiToken, ContextTag, Machine, Resource, Session } from "@agx-hub/domain";
import * as Context from "effect/Context";
import * as Digest from "effect/crypto/Digest";
import * as Effect from "effect/Effect";
import * as Base64Url from "effect/encoding/Base64Url";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import * as SqlSchema from "effect/sql/SqlSchema";
import * as Headers from "effect/http/Headers";
import * as ApiTokens from "./ApiTokens.ts";
import * as Auth from "./Auth.ts";
import * as Live from "./Live.ts";
import * as Organizations from "./Organizations.ts";
import type * as Database from "./Database.ts";

/** How a harness proved who it is. */
export const HarnessCredential = Schema.TaggedUnion({
  ApiToken: { tokenId: Schema.String },
  /** `clientName`: the name the client registered with, which names the harness when it sends none itself. */
  OAuth: { clientId: Schema.String, clientName: Schema.NullOr(Schema.String) },
});
export type HarnessCredential = typeof HarnessCredential.Type;

/**
 * Who a connection to `/mcp` acts for: a user, the machine the credential is bound to, and that machine's organization
 * with the user's role in it. `organization` is `null` when the machine has none, or the user is no longer its member.
 */
export const Principal = Schema.Struct({
  user: Session.User,
  organization: Schema.NullOr(Session.Membership),
  machine: Machine.Machine,
  credential: HarnessCredential,
  /**
   * The credential may manage agx hub: an API token made with `manage` access, or an OAuth grant with the
   * `agx-hub:manage` scope. Only then does `/mcp` list the management tools.
   */
  manage: Schema.Boolean,
  /** How the credential gets upstream tools: listed, or found with `search_tools` (`ApiToken.ToolLoading`). */
  toolLoading: ApiToken.ToolLoading,
  /** The credential's context tags, which every connection with it carries. */
  tags: Schema.Array(ContextTag.ContextTag),
});
export interface Principal extends Schema.Schema.Type<typeof Principal> {}

/** The principal of the MCP request being served; tool handlers read it. */
export class CurrentPrincipal extends Context.Service<CurrentPrincipal, Principal>()(
  "@agx-hub/server/HarnessAuth/CurrentPrincipal",
) {}

/**
 * The request carries no usable credential. `invalidToken` is set when it carried a bearer token that is unknown,
 * expired or revoked, which the `WWW-Authenticate` challenge reports as `invalid_token` (RFC 6750).
 */
export class Unauthenticated extends Schema.TaggedError<Unauthenticated>()("Unauthenticated", {
  invalidToken: Schema.Boolean,
}) {}

const AccessTokenRow = Schema.Struct({
  userId: Session.UserId,
  clientId: Schema.String,
  client_name: Schema.NullOr(Schema.String),
  machine_id: Machine.MachineId,
  machine_name: Schema.String,
  machine_tags: Schema.Array(Resource.Tag),
  machine_created_at: Schema.DateTimeUtcFromDate,
  organization_id: Session.OrganizationId,
  manage: Schema.Boolean,
  tool_loading: ApiToken.ToolLoading,
  tags: Schema.Array(Resource.Tag),
});

interface Found {
  readonly userId: Session.UserId;
  readonly machine: Machine.Machine;
  readonly organizationId: Session.OrganizationId;
  readonly credential: HarnessCredential;
  readonly manage: boolean;
  readonly toolLoading: ApiToken.ToolLoading;
  readonly tags: ReadonlyArray<string>;
}

/** Authenticates harnesses by API token or OAuth access token. */
export class HarnessAuth extends Context.Service<
  HarnessAuth,
  {
    readonly authenticate: (headers: Headers.Headers) => Effect.Effect<Principal, Unauthenticated | Database.Failure>;
  }
>()("@agx-hub/server/HarnessAuth") {}

const bearer = (headers: Headers.Headers): Option.Option<string> =>
  Headers.get(headers, "authorization").pipe(
    Option.flatMap((value) => {
      const match = /^Bearer\s+(\S+)\s*$/i.exec(value);
      return Option.fromNullishOr(match?.[1]);
    }),
  );

export const make = Effect.fn("HarnessAuth.make")(function* () {
  const sql = yield* SqlClient.SqlClient;
  const apiTokens = yield* ApiTokens.ApiTokens;
  const organizations = yield* Organizations.Organizations;
  const digest = yield* Digest.Digest;

  /**
   * An unexpired, unrevoked access token Better Auth's authorization server issued, whose grant's machine (its
   * reference ID, see `Auth`) still exists and is not deleted. Better Auth stores opaque tokens as unpadded base64url SHA-256; the
   * lookup reads its `oauth_access_tokens` table directly, as this process is both the authorization and the resource
   * server.
   */
  const findAccessToken = SqlSchema.findOneOption({
    Request: Schema.String,
    Result: AccessTokenRow,
    execute: (storedToken) => sql`
      SELECT t.user_id AS "userId", t.client_id AS "clientId", cl.name AS client_name, m.id AS machine_id, m.name AS machine_name,
             m.tags AS machine_tags, m.created_at AS machine_created_at, m.organization_id,
             -- Better Auth keeps scopes as a list; its text holds each scope whole, and no other one contains this.
             coalesce(position(${Auth.manageScope} IN t.scopes::text) > 0, false) AS manage,
             coalesce(s.tool_loading, 'native') AS tool_loading, coalesce(s.tags, '[]'::jsonb) AS tags
      FROM oauth_access_tokens t
      JOIN ${sql.literal(Live.machines)} m ON m.id = t.reference_id AND m.user_id = t.user_id
      LEFT JOIN oauth_clients cl ON cl.client_id = t.client_id
      LEFT JOIN ${sql.literal(Live.grantSettings)} s
        ON s.user_id = t.user_id AND s.client_id = t.client_id AND s.machine_id = m.id
      WHERE t.token = ${storedToken} AND t.expires_at > now() AND t.revoked IS NULL
    `,
  });

  const oauth = Effect.fn("HarnessAuth.oauth")(function* (token: string) {
    const stored = Base64Url.encode(yield* digest.digest(Digest.sha256, new TextEncoder().encode(token)));
    return Option.map(yield* findAccessToken(stored), (row): Found => ({
      userId: row.userId,
      machine: {
        id: row.machine_id,
        name: row.machine_name,
        tags: row.machine_tags,
        createdAt: row.machine_created_at,
      },
      organizationId: row.organization_id,
      credential: HarnessCredential.cases.OAuth.make({ clientId: row.clientId, clientName: row.client_name }),
      manage: row.manage,
      toolLoading: row.tool_loading,
      tags: row.tags,
    }));
  });

  const apiToken = Effect.fn("HarnessAuth.apiToken")(function* (secret: string) {
    return Option.map(yield* apiTokens.authenticate(secret), (holder): Found => ({
      userId: holder.userId,
      machine: holder.machine,
      organizationId: holder.organizationId,
      credential: HarnessCredential.cases.ApiToken.make({ tokenId: holder.tokenId }),
      manage: holder.manage,
      toolLoading: holder.toolLoading,
      tags: holder.tags,
    }));
  });

  const authenticate = Effect.fn("HarnessAuth.authenticate")(function* (headers: Headers.Headers) {
    const token = bearer(headers);
    if (Option.isNone(token)) {
      return yield* new Unauthenticated({ invalidToken: false });
    }
    const found = token.value.startsWith(ApiTokens.secretPrefix)
      ? yield* apiToken(token.value)
      : yield* oauth(token.value);
    if (Option.isNone(found)) {
      return yield* new Unauthenticated({ invalidToken: true });
    }
    const user = yield* organizations.user(found.value.userId);
    if (Option.isNone(user)) {
      return yield* new Unauthenticated({ invalidToken: true });
    }
    // The credential acts in its machine's organization, while the user is still a member of it.
    const organization = yield* organizations.membershipIn(found.value.userId, found.value.organizationId);
    return {
      user: user.value,
      organization: Option.getOrNull(organization),
      machine: found.value.machine,
      credential: found.value.credential,
      manage: found.value.manage,
      toolLoading: found.value.toolLoading,
      tags: found.value.tags,
    };
  });

  return HarnessAuth.of({ authenticate });
});

export const layer: Layer.Layer<
  HarnessAuth,
  never,
  SqlClient.SqlClient | ApiTokens.ApiTokens | Organizations.Organizations
> = Layer.effect(HarnessAuth, make()).pipe(Layer.provide(Digest.layerWebCrypto));
