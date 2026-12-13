/**
 * Users' clients (`clients`) and their API tokens (`api_tokens`), read with the OAuth grants Better Auth keeps for
 * them. One client per user and name, and per slug; a token keeps only the SHA-256 of its secret.
 */
import type * as Client from "@agx-hub/domain/Client";
import type * as Session from "@agx-hub/domain/Session";
import * as Context from "effect/Context";
import type * as Effect from "effect/Effect";
import type * as Option from "effect/Option";
import type * as Database from "./Database.ts";
import type { Holder } from "./Clients.ts";

/** A client to insert. */
export interface NewClient {
  readonly id: string;
  readonly organizationId: Session.OrganizationId;
  readonly userId: Session.UserId;
  readonly slug: string;
  readonly name: string;
  readonly signals: ReadonlyArray<string>;
  readonly toolLoading: Client.ToolLoading;
  readonly manage: boolean;
}

/** A client's new settings. */
export interface ClientChange {
  readonly userId: Session.UserId;
  readonly clientId: Client.ClientId;
  readonly name: string;
  readonly signals: ReadonlyArray<string>;
  readonly toolLoading: Client.ToolLoading;
  readonly manage: boolean;
}

/** An API token to insert. */
export interface NewApiToken {
  readonly id: string;
  readonly clientId: Client.ClientId;
  readonly name: string;
  /** The secret's first characters, kept in the clear to recognise it by. */
  readonly prefix: string;
  readonly secretHash: string;
}

/** A client whose user is no longer a member of its organization. */
export interface Departed {
  readonly id: string;
  readonly userId: string;
}

type Failure = Database.DatabaseError;

export class ClientStore extends Context.Service<
  ClientStore,
  {
    /** The user's clients with their credentials, by name. */
    readonly list: (userId: Session.UserId) => Effect.Effect<ReadonlyArray<Client.Client>, Failure>;
    readonly find: (client: {
      readonly userId: Session.UserId;
      readonly clientId: Client.ClientId;
    }) => Effect.Effect<Option.Option<Client.Client>, Failure>;
    /** Inserts a client; `false` when the user has one of that name or slug already. */
    readonly insert: (client: NewClient) => Effect.Effect<boolean, Failure>;
    /** Changes a client of the user; `false` when there is none, or another of the user's clients has the name. */
    readonly update: (change: ClientChange) => Effect.Effect<boolean, Failure>;
    /** Deletes a client and, by cascade, its API tokens, contexts and approvals. */
    readonly delete: (clientId: string) => Effect.Effect<void, Failure>;
    /** The IDs of the user's clients in the organization. */
    readonly idsIn: (clients: {
      readonly userId: Session.UserId;
      readonly organizationId: Session.OrganizationId;
    }) => Effect.Effect<ReadonlyArray<string>, Failure>;
    /** The clients whose users are no longer members of their organizations. */
    readonly departed: Effect.Effect<ReadonlyArray<Departed>, Failure>;
    readonly insertApiToken: (token: NewApiToken) => Effect.Effect<void, Failure>;
    /** Deletes an API token of the client; `false` when it has none of that ID. */
    readonly deleteApiToken: (token: {
      readonly tokenId: Client.ApiTokenId;
      readonly clientId: Client.ClientId;
    }) => Effect.Effect<boolean, Failure>;
    /** Who holds the API token whose secret has this hash. */
    readonly findBySecretHash: (secretHash: string) => Effect.Effect<Option.Option<Holder>, Failure>;
    /** Records that the token was used, at most once a minute. */
    readonly touchApiToken: (tokenId: Client.ApiTokenId) => Effect.Effect<void, Failure>;
    /** The slug and signals of every client of the users. */
    readonly signalsOf: (
      userIds: ReadonlyArray<Session.UserId>,
    ) => Effect.Effect<ReadonlyArray<{ readonly slug: string; readonly signals: ReadonlyArray<string> }>, Failure>;
  }
>()("@agx-hub/server/ClientStore") {}
