/**
 * The static OAuth client secrets of servers' personal sign-in methods (`upstream_server_secrets`): one per method of
 * a server, stored sealed; sealing is the caller's.
 */
import type * as Resource from "@agx-hub/domain/Resource";
import type * as Session from "@agx-hub/domain/Session";
import * as Context from "effect/Context";
import type * as Effect from "effect/Effect";
import type * as Option from "effect/Option";
import type * as Database from "./Database.ts";

/** Which secret: of one method of a server. */
export interface SecretKey {
  readonly organizationId: Session.OrganizationId;
  readonly resourceId: Resource.ResourceId;
  readonly method: string;
}

export class ServerSecretStore extends Context.Service<
  ServerSecretStore,
  {
    /** The sealed secret. */
    readonly find: (key: SecretKey) => Effect.Effect<Option.Option<Uint8Array>, Database.DatabaseError>;
    /** Stores the sealed secret in place of the one there was. */
    readonly put: (key: SecretKey, sealed: Uint8Array) => Effect.Effect<void, Database.DatabaseError>;
    readonly remove: (key: SecretKey) => Effect.Effect<void, Database.DatabaseError>;
  }
>()("@agx-hub/server/ServerSecretStore") {}
