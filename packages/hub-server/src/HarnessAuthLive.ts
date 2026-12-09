import * as Client from "@agx-hub/domain/Client";
import * as Resource from "@agx-hub/domain/Resource";
import * as Session from "@agx-hub/domain/Session";
import * as Digest from "effect/crypto/Digest";
import * as Effect from "effect/Effect";
import * as Base64Url from "effect/encoding/Base64Url";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import * as SqlSchema from "effect/sql/SqlSchema";
import * as Headers from "effect/http/Headers";
import * as Clients from "./Clients.ts";
import * as Organizations from "./Organizations.ts";
import { HarnessAuth, HarnessCredential, Unauthenticated } from "./HarnessAuth.ts";

const AccessTokenRow = Schema.Struct({
  user_id: Session.UserId,
  oauth_client_id: Schema.String,
  oauth_client_name: Schema.NullOr(Schema.String),
  organization_id: Session.OrganizationId,
  id: Client.ClientId,
  slug: Client.ClientSlug,
  name: Schema.String,
  tags: Schema.Array(Resource.Tag),
  tool_loading: Client.ToolLoading,
  manage: Schema.Boolean,
});

interface Found {
  readonly userId: Session.UserId;
  readonly client: Clients.Settings;
  readonly organizationId: Session.OrganizationId;
  readonly credential: HarnessCredential;
}

const bearer = (headers: Headers.Headers): Option.Option<string> =>
  Headers.get(headers, "authorization").pipe(
    Option.flatMap((value) => {
      const match = /^Bearer\s+(\S+)\s*$/i.exec(value);
      return Option.fromNullishOr(match?.[1]);
    }),
  );

export const makeHarnessAuth = Effect.fn("makeHarnessAuth")(function* () {
  const sql = yield* SqlClient.SqlClient;
  const clients = yield* Clients.Clients;
  const organizations = yield* Organizations.Organizations;
  const digest = yield* Digest.Digest;

  /**
   * An unexpired, unrevoked access token Better Auth's authorization server issued, whose grant's client (its reference
   * ID, see `Auth`) still exists. Better Auth stores opaque tokens as unpadded base64url SHA-256; the lookup reads its
   * `oauth_access_tokens` table directly, as this process is both the authorization and the resource server.
   */
  const findAccessToken = SqlSchema.findOneOption({
    Request: Schema.String,
    Result: AccessTokenRow,
    execute: (storedToken) => sql`
      SELECT t.user_id, t.client_id AS oauth_client_id, o.name AS oauth_client_name, c.organization_id, c.id, c.slug,
             c.name, c.tags, c.tool_loading, c.manage
      FROM oauth_access_tokens t
      JOIN clients c ON c.id = t.reference_id AND c.user_id = t.user_id
      LEFT JOIN oauth_clients o ON o.client_id = t.client_id
      WHERE t.token = ${storedToken} AND t.expires_at > now() AND t.revoked IS NULL
    `,
  });

  const oauth = Effect.fn("HarnessAuth.oauth")(function* (token: string) {
    const stored = Base64Url.encode(yield* digest.digest(Digest.sha256, new TextEncoder().encode(token)));
    return Option.map(yield* findAccessToken(stored), (row): Found => ({
      userId: row.user_id,
      client: {
        id: row.id,
        slug: row.slug,
        name: row.name,
        tags: row.tags,
        toolLoading: row.tool_loading,
        manage: row.manage,
      },
      organizationId: row.organization_id,
      credential: HarnessCredential.cases.OAuth.make({
        oauthClientId: row.oauth_client_id,
        oauthClientName: row.oauth_client_name,
      }),
    }));
  });

  const apiToken = Effect.fn("HarnessAuth.apiToken")(function* (secret: string) {
    return Option.map(yield* clients.authenticate(secret), (holder): Found => ({
      userId: holder.userId,
      client: holder.client,
      organizationId: holder.organizationId,
      credential: HarnessCredential.cases.ApiToken.make({ tokenId: holder.tokenId }),
    }));
  });

  const authenticate = Effect.fn("HarnessAuth.authenticate")(function* (headers: Headers.Headers) {
    const token = bearer(headers);
    if (Option.isNone(token)) {
      return yield* new Unauthenticated({ invalidToken: false });
    }
    const found = token.value.startsWith(Clients.secretPrefix)
      ? yield* apiToken(token.value)
      : yield* oauth(token.value);
    if (Option.isNone(found)) {
      return yield* new Unauthenticated({ invalidToken: true });
    }
    const user = yield* organizations.user(found.value.userId);
    if (Option.isNone(user)) {
      return yield* new Unauthenticated({ invalidToken: true });
    }
    // The credential acts in its client's organization, while the user is still a member of it.
    const organization = yield* organizations.membershipIn(found.value.userId, found.value.organizationId);
    return {
      user: user.value,
      organization: Option.getOrNull(organization),
      client: found.value.client,
      credential: found.value.credential,
    };
  });

  return HarnessAuth.of({ authenticate });
});

export const HarnessAuthLive: Layer.Layer<
  HarnessAuth,
  never,
  SqlClient.SqlClient | Clients.Clients | Organizations.Organizations
> = Layer.effect(HarnessAuth, makeHarnessAuth()).pipe(Layer.provide(Digest.layerWebCrypto));
