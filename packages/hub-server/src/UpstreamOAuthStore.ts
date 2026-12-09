/**
 * Where upstream OAuth sign-ins keep their state: the client a personal connection registered with an authorization
 * server (`upstream_oauth_clients`, one per user and server), and each sign-in in progress (`upstream_oauth_flows`,
 * under its `state`). Both are stored sealed; sealing is the caller's.
 */
import type * as Credential from "@agx-hub/domain/Credential";
import type * as Resource from "@agx-hub/domain/Resource";
import type * as Session from "@agx-hub/domain/Session";
import * as Context from "effect/Context";
import type * as DateTime from "effect/DateTime";
import type * as Effect from "effect/Effect";
import type * as Option from "effect/Option";
import type * as Database from "./Database.ts";

/** Whose registered client: a user's, for one server of an organization. */
export interface ClientKey {
  readonly organizationId: Session.OrganizationId;
  readonly userId: Session.UserId;
  readonly resourceId: Resource.ResourceId;
}

/** A kept client registration, and whether a sign-in with it has got tokens. */
export interface StoredClient {
  readonly issuer: string;
  readonly redirectUri: string;
  readonly sealed: Uint8Array;
  readonly granted: boolean;
}

/** A sign-in in progress. */
export interface Flow {
  readonly state: string;
  readonly credentialId: Credential.CredentialId;
  readonly userId: Session.UserId;
  readonly sealed: Uint8Array;
  readonly expiresAt: DateTime.Utc;
}

export class UpstreamOAuthStore extends Context.Service<
  UpstreamOAuthStore,
  {
    readonly findClient: (key: ClientKey) => Effect.Effect<Option.Option<StoredClient>, Database.DatabaseError>;
    /** Keeps a new registration in place of the one there was, not granted yet. */
    readonly putClient: (
      key: ClientKey,
      client: Omit<StoredClient, "granted">,
    ) => Effect.Effect<void, Database.DatabaseError>;
    /** Records that a sign-in with the kept registration got tokens. */
    readonly markGranted: (key: ClientKey) => Effect.Effect<void, Database.DatabaseError>;
    readonly removeClient: (key: ClientKey) => Effect.Effect<void, Database.DatabaseError>;
    readonly insertFlow: (flow: Flow) => Effect.Effect<void, Database.DatabaseError>;
    /** Removes and answers the user's sign-in of `state`, so each completes once. */
    readonly takeFlow: (request: {
      readonly state: string;
      readonly userId: Session.UserId;
    }) => Effect.Effect<Option.Option<Flow>, Database.DatabaseError>;
    /** Deletes the sign-ins that expired unfinished by `now`; answers how many. */
    readonly deleteExpiredFlows: (now: Date) => Effect.Effect<number, Database.DatabaseError>;
  }
>()("@agx-hub/server/UpstreamOAuthStore") {}
