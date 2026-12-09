import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import type * as DateTime from "effect/DateTime";
import type * as Effect from "effect/Effect";
import type * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import type * as Stream from "effect/Stream";

/** The lowercase hex SHA-256 of a blob's bytes. */
export const BlobHash = Schema.String.check(Schema.isPattern(/^[0-9a-f]{64}$/)).pipe(Schema.brand("BlobHash"));
export type BlobHash = typeof BlobHash.Type;

export class BlobStoreError extends Schema.TaggedError<BlobStoreError>()("BlobStoreError", {
  operation: Schema.Literals(["put", "get", "list", "remove"]),
  /** The blob's hash; empty for a streamed put whose hash is not known yet, and for listings. */
  hash: Schema.String,
  message: Schema.String,
  cause: Schema.optional(Schema.Defect()),
}) {}

/** The stored bytes do not hash to their address: the storage was corrupted or altered. */
export class BlobIntegrityError extends Schema.TaggedError<BlobIntegrityError>()("BlobIntegrityError", {
  hash: Schema.String,
  actual: Schema.String,
}) {}

/** No blob has this hash (`getStream`; `get` answers `None` instead). */
export class BlobNotFound extends Schema.TaggedError<BlobNotFound>()("BlobNotFound", {
  hash: Schema.String,
}) {}

/** What a put stored: the blob's address and length. */
export interface Stored {
  readonly hash: BlobHash;
  readonly size: number;
}

/** A blob in the store and when it was stored (written, or last rewritten). */
export interface Listed {
  readonly hash: BlobHash;
  readonly storedAt: DateTime.Utc;
}

/**
 * The deployment's content-addressed storage for file contents, in PostgreSQL. Blobs are immutable: putting the same
 * bytes twice stores them once and returns the same hash.
 *
 * `putStream` and `getStream` move a blob through in bounded pieces, hashing it incrementally (`Sha256`), so a large
 * file is never held in memory whole: a put streams to staging chunk rows and promotes them to its hash at the end, or
 * discards them when the blob is there already or the put fails. `list` and `remove` serve the cleanup worker's sweep; `removeAbandoned` deletes what
 * interrupted puts left in staging.
 *
 * A put of bytes the store has already renews the blob's stored time when it is older than `touchAfter`: the sweep
 * removes only unreferenced blobs stored longer ago than its grace period, so a blob a writer has just put, and is
 * about to reference, is never swept away between the put and the reference, however old its first copy is.
 */
export class BlobStore extends Context.Service<
  BlobStore,
  {
    readonly put: (bytes: Uint8Array) => Effect.Effect<BlobHash, BlobStoreError>;
    /** Stores what the stream yields, holding at most one chunk (`chunkSize`) in memory. */
    readonly putStream: <E>(stream: Stream.Stream<Uint8Array, E>) => Effect.Effect<Stored, BlobStoreError | E>;
    /** `None` when no blob has this hash; fails with `BlobIntegrityError` when the stored bytes do not match it. */
    readonly get: (hash: BlobHash) => Effect.Effect<Option.Option<Uint8Array>, BlobStoreError | BlobIntegrityError>;
    /**
     * The blob's bytes as they are read. The hash is checked as they pass: a corrupted blob's bytes are emitted, then
     * the stream fails with `BlobIntegrityError` at its end, so a consumer must not trust them before it completes.
     */
    readonly getStream: (
      hash: BlobHash,
    ) => Stream.Stream<Uint8Array, BlobStoreError | BlobIntegrityError | BlobNotFound>;
    /** Every stored blob, in no particular order. */
    readonly list: Stream.Stream<Listed, BlobStoreError>;
    /** Deletes the blob; removing one that is not there succeeds. */
    readonly remove: (hash: BlobHash) => Effect.Effect<void, BlobStoreError>;
    /** Deletes what puts interrupted before `before` left in staging (a crash mid-upload, say). */
    readonly removeAbandoned: (before: DateTime.Utc) => Effect.Effect<void, BlobStoreError>;
  }
>()("@agx-hub/server/BlobStore") {}

/** How stale a blob's stored time may get before a put of the same bytes renews it (see `BlobStore`). */
export const touchAfter = Duration.hours(1);
