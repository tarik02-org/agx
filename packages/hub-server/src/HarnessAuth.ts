import * as Client from "@agx-hub/domain/Client";
import * as Session from "@agx-hub/domain/Session";
import * as Context from "effect/Context";
import type * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import type * as Headers from "effect/http/Headers";
import * as Clients from "./Clients.ts";
import type * as Database from "./Database.ts";

/** Which credential of its client a harness proved who it is with. */
export const HarnessCredential = Schema.TaggedUnion({
  ApiToken: { tokenId: Client.ApiTokenId },
  /** `oauthClientName`: the name the OAuth client registered with, which names the harness when it sends none itself. */
  OAuth: { oauthClientId: Schema.String, oauthClientName: Schema.NullOr(Schema.String) },
});
export type HarnessCredential = typeof HarnessCredential.Type;

/**
 * Who a session on `/mcp` acts for: a user, the client the credential belongs to (with what the client gives its
 * sessions), and that client's organization with the user's role in it. `organization` is `null` when the user is no
 * longer a member of it.
 */
export const Principal = Schema.Struct({
  user: Session.User,
  organization: Schema.NullOr(Session.Membership),
  client: Clients.Settings,
  credential: HarnessCredential,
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

/** Authenticates harnesses by API token or OAuth access token. */
export class HarnessAuth extends Context.Service<
  HarnessAuth,
  {
    readonly authenticate: (
      headers: Headers.Headers,
    ) => Effect.Effect<Principal, Unauthenticated | Database.DatabaseError>;
  }
>()("@agx-hub/server/HarnessAuth") {}
