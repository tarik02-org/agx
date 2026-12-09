/**
 * Credentials for upstream MCP servers: storage (sealed with `Encryption`), who may see, change and use each, the
 * OAuth sign-in that fills OAuth ones, and the `HttpClient` middleware that authenticates agx hub's requests with them.
 *
 * Shared credentials belong to the organization or one of its teams; owners and admins manage them, and a server
 * resource names one (`McpAuth.Shared`). Personal ones (connections) belong to one user and one server that allows a
 * personal method, under a name (`Resource.ConnectionName`): a user may keep several per server, one per account;
 * each user manages their own. A team's credential is used only for that team's members.
 */
import type * as Credential from "@agx-hub/domain/Credential";
import type * as Resource from "@agx-hub/domain/Resource";
import type * as Session from "@agx-hub/domain/Session";
import type * as Team from "@agx-hub/domain/Team";
import * as Context from "effect/Context";
import type * as Schema from "effect/Schema";
import type * as Effect from "effect/Effect";
import type * as UpstreamAccess from "./UpstreamAccess.ts";
import type * as Database from "./Database.ts";
import type * as Encryption from "./Encryption.ts";
import type * as MemberAccess from "./MemberAccess.ts";

/** The hub's own failures: a query, decoding or encoding our values, sealing or opening a secret. */
type Failure = Database.DatabaseError | Schema.SchemaError | Encryption.EncryptionFailed | Encryption.OpenFailure;

/** A finished OAuth sign-in: the credential it filled, and the page it started from, if it said. */
export interface Completed {
  readonly credential: Credential.Credential;
  readonly returnTo: string | null;
}

export class UpstreamCredentials extends Context.Service<
  UpstreamCredentials,
  {
    /** The organization's shared credentials and the member's own personal ones. */
    readonly list: (member: MemberAccess.Member) => Effect.Effect<ReadonlyArray<Credential.Credential>, Failure>;
    readonly create: (
      member: MemberAccess.Member,
      request: Credential.CreateCredential,
    ) => Effect.Effect<Credential.Credential, Session.Forbidden | Session.InvalidRequest | Team.TeamNotFound | Failure>;
    readonly update: (
      member: MemberAccess.Member,
      credentialId: Credential.CredentialId,
      request: Credential.UpdateCredential,
    ) => Effect.Effect<
      Credential.Credential,
      Session.Forbidden | Session.InvalidRequest | Credential.CredentialNotFound | Failure
    >;
    readonly remove: (
      member: MemberAccess.Member,
      credentialId: Credential.CredentialId,
    ) => Effect.Effect<void, Session.Forbidden | Credential.CredentialNotFound | Failure>;
    /** Starts the OAuth sign-in of a shared OAuth credential. */
    readonly authorize: (
      member: MemberAccess.Member,
      credentialId: Credential.CredentialId,
      options: Credential.StartAuthorization,
    ) => Effect.Effect<
      Credential.Authorization,
      Session.Forbidden | Session.InvalidRequest | Credential.CredentialNotFound | Credential.OAuthFailed | Failure
    >;

    /** The servers the member sees that allow a personal method, with the member's connections to each. */
    readonly connections: (
      member: MemberAccess.Member,
    ) => Effect.Effect<ReadonlyArray<Credential.ServerConnections>, Failure>;
    /** Writes the member's connection to a server under a name, creating it when they have none of that name. */
    readonly connect: (
      member: MemberAccess.Member,
      resourceId: Resource.ResourceId,
      connection: Resource.ConnectionName,
      secret: Credential.PersonalSecretInput,
    ) => Effect.Effect<Credential.ServerConnections, Resource.ResourceNotFound | Session.InvalidRequest | Failure>;
    readonly renameConnection: (
      member: MemberAccess.Member,
      resourceId: Resource.ResourceId,
      connection: Resource.ConnectionName,
      name: Resource.ConnectionName,
    ) => Effect.Effect<
      Credential.ServerConnections,
      Resource.ResourceNotFound | Credential.ConnectionNotFound | Credential.ConnectionNameTaken | Failure
    >;
    /** Puts the member's connections to a server in the order of `names`, those not named after them. */
    readonly reorderConnections: (
      member: MemberAccess.Member,
      resourceId: Resource.ResourceId,
      names: ReadonlyArray<Resource.ConnectionName>,
    ) => Effect.Effect<Credential.ServerConnections, Resource.ResourceNotFound | Failure>;
    readonly disconnect: (
      member: MemberAccess.Member,
      resourceId: Resource.ResourceId,
      connection: Resource.ConnectionName,
    ) => Effect.Effect<void, Resource.ResourceNotFound | Failure>;
    /**
     * Starts the OAuth sign-in of the member's connection to a server under a name (creating it when they have none of
     * that name), with one of its OAuth methods.
     */
    readonly authorizeConnection: (
      member: MemberAccess.Member,
      resourceId: Resource.ResourceId,
      connection: Resource.ConnectionName,
      options: Credential.StartAuthorization,
    ) => Effect.Effect<
      Credential.Authorization,
      Resource.ResourceNotFound | Session.InvalidRequest | Credential.OAuthFailed | Failure
    >;
    /**
     * Finishes a sign-in from the URL the provider redirected to: its `state` must name a sign-in this user started
     * that has not expired, and its `code` is exchanged with that sign-in's PKCE verifier. Each sign-in completes once.
     */
    readonly complete: (
      userId: Session.UserId,
      redirectedTo: string,
    ) => Effect.Effect<Completed, Credential.OAuthFailed | Failure>;
    /** Sets or removes the static OAuth client secret of one OAuth method of a server's personal connections. */
    readonly setClientSecret: (
      organizationId: Session.OrganizationId,
      resourceId: Resource.ResourceId,
      method: string,
      clientSecret: string | null,
    ) => Effect.Effect<void, Resource.ResourceNotFound | Failure>;

    /** Whether, and with what, agx hub reaches a server for a target, with one of the target's connections to it. */
    readonly access: (
      target: UpstreamAccess.Target,
      server: UpstreamAccess.McpServerSpec,
      resource: Pick<Resource.Resource, "id" | "ownerId">,
      connection: Resource.ConnectionName,
    ) => Effect.Effect<UpstreamAccess.Access, Database.DatabaseError>;
    /** The middleware that authenticates requests with a credential (`Ready.credentialId`). */
    readonly transform: (
      credentialId: Credential.CredentialId | null,
    ) => Effect.Effect<UpstreamAccess.Transform, Database.DatabaseError | Encryption.OpenFailure>;
  }
>()("@agx-hub/server/UpstreamCredentials") {}
