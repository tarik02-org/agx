/** The one-time links to paste a secret for a personal connection (`secret_requests`, see `SecretRequests`). */
import type * as Resource from "@agx-hub/domain/Resource";
import type * as SecretRequest from "@agx-hub/domain/SecretRequest";
import type * as Session from "@agx-hub/domain/Session";
import * as Context from "effect/Context";
import type * as DateTime from "effect/DateTime";
import type * as Effect from "effect/Effect";
import type * as Option from "effect/Option";
import type * as Database from "./Database.ts";

/** A request as stored: whose it is, what it asks for, until when, and when it was used. */
export interface StoredRequest {
  readonly id: SecretRequest.SecretRequestId;
  readonly organizationId: Session.OrganizationId;
  readonly userId: Session.UserId;
  readonly resourceId: Resource.ResourceId;
  readonly connection: Resource.ConnectionName;
  readonly kind: SecretRequest.SecretKind;
  readonly expiresAt: DateTime.Utc;
  readonly usedAt: DateTime.Utc | null;
}

export class SecretRequestStore extends Context.Service<
  SecretRequestStore,
  {
    readonly insert: (request: Omit<StoredRequest, "usedAt">) => Effect.Effect<void, Database.DatabaseError>;
    /** The user's request in the organization; anyone else's is none. */
    readonly findOwn: (request: {
      readonly id: SecretRequest.SecretRequestId;
      readonly userId: Session.UserId;
      readonly organizationId: Session.OrganizationId;
    }) => Effect.Effect<Option.Option<StoredRequest>, Database.DatabaseError>;
    /** Marks the request used at `at`, unless it was used or expired by then; `false` when it was. */
    readonly claim: (
      id: SecretRequest.SecretRequestId,
      at: DateTime.Utc,
    ) => Effect.Effect<boolean, Database.DatabaseError>;
    /** Deletes the requests used, or expired by `now`; answers how many. */
    readonly deleteSpent: (now: Date) => Effect.Effect<number, Database.DatabaseError>;
  }
>()("@agx-hub/server/SecretRequestStore") {}
