import * as Clock from "effect/Clock";
import * as Duration from "effect/Duration";
import * as Digest from "effect/crypto/Digest";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as SqlClient from "effect/sql/SqlClient";
import type * as SqlError from "effect/sql/SqlError";
import * as SqlSchema from "effect/sql/SqlSchema";
import * as Database from "./Database.ts";
import * as RandomId from "./RandomId.ts";
import * as Sha256 from "./Sha256.ts";
import { BlobHash, BlobIntegrityError, BlobNotFound, BlobStore, touchAfter } from "./BlobStore.ts";
import type { Listed, Stored } from "./BlobStore.ts";

const isBlobHash = Schema.is(BlobHash);

/** How much a streamed put writes per `blob_chunks` row. */
export const chunkSize = 1024 * 1024;

// SAFETY: SHA-256 in lowercase hex is exactly what `BlobHash` checks for.
const asHash = (hex: string) => hex as BlobHash;

/** A plain view, not the `Buffer` subclass the driver hands out. */
const plain = (bytes: Uint8Array) => new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength);

/** The pieces, one after another, in one buffer. */
const concatenate = (pieces: ReadonlyArray<Uint8Array>) => {
  const out = new Uint8Array(pieces.reduce((total, piece) => total + piece.length, 0));
  let offset = 0;
  for (const piece of pieces) {
    out.set(piece, offset);
    offset += piece.length;
  }
  return out;
};

/** The stream's bytes in parts of exactly `size` bytes, the last one shorter; holds at most one part. */
const parts = <E>(stream: Stream.Stream<Uint8Array, E>, size: number): Stream.Stream<Uint8Array, E> =>
  Stream.suspend(() => {
    let buffer = new Uint8Array(size);
    let filled = 0;
    const full = Stream.flattenIterable(
      Stream.map(stream, (chunk) => {
        const out: Array<Uint8Array> = [];
        let offset = 0;
        while (offset < chunk.length) {
          const take = Math.min(size - filled, chunk.length - offset);
          buffer.set(chunk.subarray(offset, offset + take), filled);
          filled += take;
          offset += take;
          if (filled === size) {
            out.push(buffer);
            buffer = new Uint8Array(size);
            filled = 0;
          }
        }
        return out;
      }),
    );
    return Stream.concat(
      full,
      Stream.suspend(() => (filled === 0 ? Stream.empty : Stream.make(buffer.subarray(0, filled)))),
    );
  });

/** A streamed operation's policy, as `Database.failsAs` is an effect's. */
const streamFailsAs =
  (operation: string) =>
  <A>(stream: Stream.Stream<A, SqlError.SqlError | Schema.SchemaError>): Stream.Stream<A, Database.DatabaseError> =>
    Stream.mapError(stream, (cause) => new Database.DatabaseError({ operation, cause }));

const BlobRow = Schema.Struct({ content: Schema.NullOr(Schema.Uint8Array) });
const ChunkRow = Schema.Struct({ content: Schema.Uint8Array });
const ListedRow = Schema.Struct({ hash: Schema.String, created_at: Schema.DateTimeUtcFromDate });
const StaleRow = Schema.Struct({ stale: Schema.Boolean });

/**
 * The `blobs` table (migration `0001_Baseline`). A whole put is one row. A streamed put cannot be one row without
 * holding the blob whole (a `bytea` is a single value, and PostgreSQL's large objects are outside the table, its
 * transactions' cleanup and PGlite), so it writes `blob_chunks` rows of `chunkSize` under a staging `upload_id` as they
 * arrive, then, knowing the hash, adds a `blobs` row without `content` and hands the chunks to it; reads of such a blob
 * go chunk by chunk.
 */
export const makeBlobStore = Effect.fn("makeBlobStore")(function* () {
  const sql = yield* SqlClient.SqlClient;
  const random = yield* SecureRandom.SecureRandom;
  const digest = yield* Digest.Digest;
  const findContent = SqlSchema.findOneOption({
    Request: BlobHash,
    Result: BlobRow,
    execute: (hash) => sql`SELECT content FROM blobs WHERE hash = ${hash}`,
  });
  const findChunk = SqlSchema.findOneOption({
    Request: Schema.Struct({ hash: BlobHash, seq: Schema.Int }),
    Result: ChunkRow,
    execute: ({ hash, seq }) => sql`SELECT content FROM blob_chunks WHERE blob_hash = ${hash} AND seq = ${seq}`,
  });
  const findPage = SqlSchema.findAll({
    Request: Schema.String,
    Result: ListedRow,
    execute: (after) => sql`SELECT hash, created_at FROM blobs WHERE hash > ${after} ORDER BY hash LIMIT 1000`,
  });
  const findStale = SqlSchema.findOneOption({
    Request: Schema.Struct({ hash: BlobHash, before: Schema.DateTimeUtcFromDate }),
    Result: StaleRow,
    execute: ({ hash, before }) => sql`SELECT created_at < ${before} AS stale FROM blobs WHERE hash = ${hash}`,
  });
  const insertChunked = SqlSchema.findAll({
    Request: Schema.Struct({ hash: BlobHash, size: Schema.Int, createdAt: Schema.Date }),
    Result: Schema.Struct({ hash: Schema.String }),
    execute: ({ hash, size, createdAt }) => sql`
      INSERT INTO blobs (hash, content, size, created_at) VALUES (${hash}, NULL, ${size}, ${createdAt})
      ON CONFLICT (hash) DO NOTHING
      RETURNING hash
    `,
  });

  const hashOf = (bytes: Uint8Array) => Effect.map(digest.digestHex(Digest.sha256, bytes), asHash);

  /** Stored times come from the Effect clock, as the sweep's threshold does, not the database's. */
  const storedNow = Effect.map(DateTime.now, DateTime.toDateUtc);

  /** Whether the blob is stored already; when it is, and its stored time is older than `touchAfter`, that becomes now. */
  const storedAlready = (hash: BlobHash) =>
    Effect.gen(function* () {
      const before = (yield* Clock.currentTimeMillis) - Duration.toMillis(touchAfter);
      const found = yield* findStale({ hash, before: DateTime.toUtc(DateTime.makeUnsafe(before)) });
      if (Option.isNone(found)) {
        return false;
      }
      if (found.value.stale) {
        yield* sql`UPDATE blobs SET created_at = ${yield* storedNow} WHERE hash = ${hash}`;
      }
      return true;
    });

  /** A chunked blob's chunks, one query each. */
  const chunks = (hash: BlobHash): Stream.Stream<Uint8Array, Database.DatabaseError> =>
    Stream.paginate(0, (seq) =>
      Effect.map(findChunk({ hash, seq }), (found) =>
        Option.match(found, {
          onNone: () => [[], Option.none<number>()] as const,
          onSome: (row) => [[row.content], Option.some(seq + 1)] as const,
        }),
      ),
    ).pipe(streamFailsAs("BlobStore.get"));

  const put = Effect.fn("BlobStore.put")(function* (bytes: Uint8Array) {
    const hash = yield* hashOf(bytes);
    if (!(yield* storedAlready(hash))) {
      yield* Effect.flatMap(
        storedNow,
        (now) =>
          sql`INSERT INTO blobs ${sql.insert({ hash, content: bytes, size: bytes.length, created_at: now })} ON CONFLICT (hash) DO NOTHING`,
      );
    }
    return hash;
  }, Database.failsAs("BlobStore.put"));

  const putStream = <E>(stream: Stream.Stream<Uint8Array, E>): Effect.Effect<Stored, Database.DatabaseError | E> =>
    Effect.gen(function* () {
      const uploadId = yield* RandomId.make("upl_").pipe(Effect.provideService(SecureRandom.SecureRandom, random));
      let committed = false;
      // An existing blob has these bytes already, and a failed put left only staging chunks: both are dropped here.
      yield* Effect.addFinalizer(() =>
        committed ? Effect.void : Effect.ignore(sql`DELETE FROM blob_chunks WHERE upload_id = ${uploadId}`),
      );
      const hasher = Sha256.make();
      let seq = 0;
      yield* Stream.runForEach(parts(stream, chunkSize), (part) =>
        Effect.gen(function* () {
          hasher.update(part);
          const index = seq;
          seq += 1;
          yield* sql`
            INSERT INTO blob_chunks (upload_id, seq, content, created_at)
            VALUES (${uploadId}, ${index}, ${part}, ${yield* storedNow})
          `.pipe(Database.failsAs("BlobStore.putStream"));
        }),
      );
      const hash = asHash(hasher.digestHex());
      const size = hasher.length();
      const promote = Effect.gen(function* () {
        if (yield* storedAlready(hash)) {
          return;
        }
        yield* sql.withTransaction(
          Effect.gen(function* () {
            const inserted = yield* insertChunked({ hash, size, createdAt: yield* storedNow });
            // A concurrent put of the same bytes won; the finalizer drops this upload's chunks.
            if (inserted.length > 0) {
              yield* sql`UPDATE blob_chunks SET blob_hash = ${hash} WHERE upload_id = ${uploadId}`;
              committed = true;
            }
          }),
        );
      });
      yield* promote.pipe(Database.failsAs("BlobStore.putStream"));
      const stored: Stored = { hash, size };
      return stored;
    }).pipe(Effect.scoped, Effect.withSpan("BlobStore.putStream"));

  const get = Effect.fn("BlobStore.get")(function* (hash: BlobHash) {
    const found = yield* findContent(hash).pipe(Database.failsAs("BlobStore.get"));
    if (Option.isNone(found)) {
      return Option.none<Uint8Array>();
    }
    const bytes = found.value.content ?? concatenate(yield* Stream.runCollect(chunks(hash)));
    const actual = yield* hashOf(bytes);
    if (actual !== hash) {
      return yield* new BlobIntegrityError({ hash, actual });
    }
    return Option.some(plain(bytes));
  });

  const getStream = (
    hash: BlobHash,
  ): Stream.Stream<Uint8Array, Database.DatabaseError | BlobIntegrityError | BlobNotFound> =>
    Stream.unwrap(
      Effect.gen(function* () {
        const found = yield* findContent(hash).pipe(Database.failsAs("BlobStore.getStream"));
        if (Option.isNone(found)) {
          return yield* new BlobNotFound({ hash });
        }
        const content = found.value.content;
        const hasher = Sha256.make();
        const verified = Effect.suspend(() => {
          const actual = hasher.digestHex();
          return actual === hash ? Effect.void : Effect.fail(new BlobIntegrityError({ hash, actual }));
        });
        return (content === null ? chunks(hash) : Stream.make(content)).pipe(
          Stream.map((chunk) => {
            hasher.update(chunk);
            return plain(chunk);
          }),
          Stream.concat(Stream.fromEffectDrain(verified)),
        );
      }),
    );

  const list: Stream.Stream<Listed, Database.DatabaseError> = Stream.paginate("", (after) =>
    Effect.map(findPage(after), (rows) => {
      const listed = rows.flatMap((row): Array<Listed> =>
        isBlobHash(row.hash) ? [{ hash: row.hash, storedAt: row.created_at }] : [],
      );
      const last = rows.at(-1);
      return [listed, rows.length === 1000 && last !== undefined ? Option.some(last.hash) : Option.none()] as const;
    }),
  ).pipe(streamFailsAs("BlobStore.list"));

  return BlobStore.of({
    put,
    putStream,
    get,
    getStream,
    list,
    // A streamed blob's chunks go first, in the same transaction.
    remove: Effect.fn("BlobStore.remove")((hash: BlobHash) =>
      sql
        .withTransaction(
          Effect.andThen(
            sql`DELETE FROM blob_chunks WHERE blob_hash = ${hash}`,
            sql`DELETE FROM blobs WHERE hash = ${hash}`,
          ),
        )
        .pipe(Effect.asVoid, Database.failsAs("BlobStore.remove")),
    ),
    removeAbandoned: Effect.fn("BlobStore.removeAbandoned")((before: DateTime.Utc) =>
      sql`DELETE FROM blob_chunks WHERE blob_hash IS NULL AND created_at < ${DateTime.toDateUtc(before)}`.pipe(
        Effect.asVoid,
        Database.failsAs("BlobStore.removeAbandoned"),
      ),
    ),
  });
});

export const BlobStoreLive: Layer.Layer<BlobStore, never, SqlClient.SqlClient> = Layer.effect(
  BlobStore,
  makeBlobStore(),
).pipe(Layer.provide(Digest.layerWebCrypto), Layer.provide(SecureRandom.layerWebCrypto));
