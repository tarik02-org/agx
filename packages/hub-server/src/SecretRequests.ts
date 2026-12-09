/**
 * One-time links to paste a token or headers for a personal connection (`SecretRequest`). agx hub hands a harness the
 * link instead of the secret field, and the user opens it in a browser signed in as themselves; the secret goes from
 * there to `UpstreamCredentials.connect`, as the Connections page sends it.
 *
 * A request names its user, organization, server, connection and what to paste; only that user sees it, for `lifetimeMillis`,
 * and it is claimed in the same transaction that stores the connection, so it works once.
 */
import type * as Credential from "@agx-hub/domain/Credential";
import type * as Resource from "@agx-hub/domain/Resource";
import type * as SecretRequest from "@agx-hub/domain/SecretRequest";
import type * as Session from "@agx-hub/domain/Session";
import * as Context from "effect/Context";
import type * as Schema from "effect/Schema";
import type * as DateTime from "effect/DateTime";
import type * as Effect from "effect/Effect";
import type * as Database from "./Database.ts";
import type * as Encryption from "./Encryption.ts";
import type * as MemberAccess from "./MemberAccess.ts";

/** The hub's own failures: a query, decoding or encoding our values, sealing a submitted secret. */
type Failure = Database.DatabaseError | Schema.SchemaError | Encryption.EncryptionFailed | Encryption.OpenFailure;

/** How long a link works after it was made. */
export const lifetimeMillis = 15 * 60 * 1000;

/** A request just made: its page and when it stops working. */
export interface Created {
  readonly id: SecretRequest.SecretRequestId;
  readonly url: string;
  readonly expiresAt: DateTime.Utc;
}

export class SecretRequests extends Context.Service<
  SecretRequests,
  {
    /**
     * Makes a link for the member to paste a secret of `kind` for their connection (by name) to a server that takes
     * one.
     */
    readonly create: (
      member: MemberAccess.Member,
      resourceId: Resource.ResourceId,
      connection: Resource.ConnectionName,
      kind: SecretRequest.SecretKind,
    ) => Effect.Effect<Created, Resource.ResourceNotFound | Session.InvalidRequest | Failure>;
    /** A request of the member's; anyone else's is not found. */
    readonly get: (
      member: MemberAccess.Member,
      requestId: SecretRequest.SecretRequestId,
    ) => Effect.Effect<SecretRequest.SecretRequest, SecretRequest.SecretRequestNotFound | Failure>;
    /** Stores the secret as the member's connection and closes the request. */
    readonly submit: (
      member: MemberAccess.Member,
      requestId: SecretRequest.SecretRequestId,
      secret: Credential.PersonalSecretInput,
    ) => Effect.Effect<
      Credential.ServerConnections,
      | SecretRequest.SecretRequestNotFound
      | SecretRequest.SecretRequestClosed
      | Resource.ResourceNotFound
      | Session.InvalidRequest
      | Failure
    >;
  }
>()("@agx-hub/server/SecretRequests") {}
