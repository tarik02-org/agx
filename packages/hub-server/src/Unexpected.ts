/**
 * The edges' policy for failures no request can avoid: the hub's own infrastructure or data broke. Services fail with
 * these as typed errors; only the edges (the HTTP API handlers, the MCP endpoint and its tools) turn them into defects,
 * which the API answers with 500 and the MCP endpoint with an internal error, and both log.
 */
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Auth from "./Auth.ts";
import * as BlobStore from "./BlobStore.ts";
import * as Database from "./Database.ts";
import * as Encryption from "./Encryption.ts";

/** Every failure the edges treat as unexpected. */
export const Unexpected = Schema.Union([
  Auth.AuthError,
  Database.DatabaseError,
  Schema.instanceOf(Schema.SchemaError),
  Encryption.EncryptionFailed,
  Encryption.DecryptionFailed,
  Encryption.MalformedEnvelope,
  Encryption.UnknownKeyVersion,
  BlobStore.BlobIntegrityError,
]);
export type Unexpected = typeof Unexpected.Type;

const isUnexpected = Schema.is(Unexpected);

/** Turns the unexpected failures of `effect` into defects, leaving its other failures as they are. */
export const orDie = <A, E, R>(effect: Effect.Effect<A, E, R>): Effect.Effect<A, Exclude<E, Unexpected>, R> =>
  Effect.catch(effect, (error) =>
    isUnexpected(error)
      ? Effect.die(error)
      : // SAFETY: every error that is not `Unexpected` is one of `Exclude<E, Unexpected>`.
        Effect.fail(error as Exclude<E, Unexpected>),
  );
