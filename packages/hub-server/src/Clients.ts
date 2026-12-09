/**
 * Each user's clients and their credentials: the API tokens made for a client, and the OAuth grants a harness got when
 * the user signed it in for one on the consent page (Better Auth's consents, tokens and refresh tokens, with the client
 * as their reference ID; see `Auth`). A client decides what its sessions get (context tags, tool loading, manage
 * permission); its credentials only prove who is asking.
 */
import * as Client from "@agx-hub/domain/Client";
import type * as Organization from "@agx-hub/domain/Organization";
import * as Resource from "@agx-hub/domain/Resource";
import type * as Session from "@agx-hub/domain/Session";
import * as Context from "effect/Context";
import type * as Effect from "effect/Effect";
import type * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import type * as Database from "./Database.ts";

type Failure = Database.DatabaseError;

/** Every API token secret starts with this, so the MCP endpoint tells them from OAuth access tokens. */
export const secretPrefix = "agxh_";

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
