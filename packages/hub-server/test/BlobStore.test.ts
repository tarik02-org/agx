import { describe, expect, it } from "@effect/vitest";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import * as SqlClient from "effect/sql/SqlClient";

import * as BlobStore from "../src/BlobStore.ts";
import { BlobStoreLive } from "../src/BlobStoreLive.ts";
import { sha256 } from "@noble/hashes/sha2.js";
import * as Hex from "effect/encoding/Hex";
import * as TestDatabase from "./TestDatabase.ts";

const sha256Hex = (bytes: Uint8Array) => Hex.encode(sha256(bytes));

const textEncoder = new TextEncoder();

// SHA-256 of "hello"
const helloHash = "2cf24dba5fb0a30e26e83b2ac5b9e29e1b161e5c1fa7425e73043362938b9824";

/** Deterministic bytes, so failures reproduce. */
const bytesOf = (length: number, seed: number): Uint8Array => {
  const out = new Uint8Array(length);
  let x = seed;
  for (let i = 0; i < length; i++) {
    x = (x * 1_103_515_245 + 12_345) % 2_147_483_648;
    out[i] = x % 256;
  }
  return out;
};

/** `bytes` as a stream of chunks of odd sizes. */
const chunked = (bytes: Uint8Array, size = 65_537): Stream.Stream<Uint8Array> => {
  const pieces: Array<Uint8Array> = [];
  for (let offset = 0; offset < bytes.length; offset += size) {
    pieces.push(bytes.slice(offset, offset + size));
  }
  return Stream.fromIterable(pieces);
};

const collect = <E>(stream: Stream.Stream<Uint8Array, E>) =>
  Effect.map(Stream.runCollect(stream), (pieces) => {
    const out = new Uint8Array(pieces.reduce((total, piece) => total + piece.length, 0));
    let offset = 0;
    for (const piece of pieces) {
      out.set(piece, offset);
      offset += piece.length;
    }
    return out;
  });

/** Reaches behind the store: corrupts a blob's bytes, and plants or counts what interrupted puts leave in staging. */
class Backdoor extends Context.Service<
  Backdoor,
  {
    readonly corrupt: (hash: BlobStore.BlobHash, bytes: Uint8Array) => Effect.Effect<void>;
    /** Adds a leftover of an interrupted put, made long ago. */
    readonly plantAbandoned: Effect.Effect<void>;
    readonly staged: Effect.Effect<number>;
    /** Makes the blob look stored at `longAgo`. */
    readonly age: (hash: BlobStore.BlobHash) => Effect.Effect<void>;
  }
>()("@agx-hub/server/test/BlobStore.test/Backdoor") {}

const listed = Effect.flatMap(BlobStore.BlobStore, (store) =>
  Effect.map(Stream.runCollect(store.list), (all) => all.map((entry) => entry.hash)),
);

const longAgo = "2020-01-01T00:00:00.000Z";

const layerDb = Layer.effect(
  Backdoor,
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    return Backdoor.of({
      corrupt: (hash, bytes) =>
        sql`UPDATE blobs SET content = ${bytes} WHERE hash = ${hash}`.pipe(Effect.asVoid, Effect.orDie),
      plantAbandoned: sql`
        INSERT INTO blob_chunks (upload_id, seq, content, created_at)
        VALUES ('abandoned', 0, ${textEncoder.encode("partial")}, ${longAgo}::timestamptz)
      `.pipe(Effect.asVoid, Effect.orDie),
      staged: sql<{ count: number }>`SELECT count(*)::int AS count FROM blob_chunks WHERE blob_hash IS NULL`.pipe(
        Effect.map((rows) => rows[0]?.count ?? 0),
        Effect.orDie,
      ),
      age: (hash) =>
        sql`UPDATE blobs SET created_at = ${longAgo}::timestamptz WHERE hash = ${hash}`.pipe(
          Effect.asVoid,
          Effect.orDie,
        ),
    });
  }),
).pipe(Layer.merge(BlobStoreLive), Layer.provide(TestDatabase.layer));

describe("BlobStore", () => {
  it.layer(layerDb)((it) => {
    it.effect("returns the SHA-256 of what it stores and reads it back", () =>
      Effect.gen(function* () {
        const store = yield* BlobStore.BlobStore;
        const hash = yield* store.put(textEncoder.encode("hello"));
        expect(hash).toBe(helloHash);
        expect(Option.isSome(yield* store.get(hash))).toBe(true);
        expect(yield* store.get(hash)).toEqual(Option.some(textEncoder.encode("hello")));
      }),
    );

    it.effect("stores the same bytes once", () =>
      Effect.gen(function* () {
        const store = yield* BlobStore.BlobStore;
        const bytes = textEncoder.encode("twice");
        expect(yield* store.put(bytes)).toBe(yield* store.put(bytes));
      }),
    );

    it.effect("stores empty and binary blobs", () =>
      Effect.gen(function* () {
        const store = yield* BlobStore.BlobStore;
        const binary = Uint8Array.from({ length: 256 }, (_, index) => index);
        const empty = yield* store.put(new Uint8Array(0));
        expect(empty).toBe("e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855");
        expect(yield* store.get(empty)).toEqual(Option.some(new Uint8Array(0)));
        expect(yield* store.get(yield* store.put(binary))).toEqual(Option.some(binary));
      }),
    );

    it.effect("knows nothing of an unknown hash", () =>
      Effect.gen(function* () {
        const store = yield* BlobStore.BlobStore;
        const unknown = BlobStore.BlobHash.make("0".repeat(64));
        expect(Option.isSome(yield* store.get(unknown))).toBe(false);
        expect(yield* store.get(unknown)).toEqual(Option.none());
        const error = yield* Effect.flip(Stream.runDrain(store.getStream(unknown)));
        expect(error).toBeInstanceOf(BlobStore.BlobNotFound);
      }),
    );

    it.effect("fails a read whose bytes do not match the hash", () =>
      Effect.gen(function* () {
        const store = yield* BlobStore.BlobStore;
        const backdoor = yield* Backdoor;
        const hash = yield* store.put(textEncoder.encode("intact"));
        yield* backdoor.corrupt(hash, textEncoder.encode("altered"));
        const error = yield* Effect.flip(store.get(hash));
        expect(error).toBeInstanceOf(BlobStore.BlobIntegrityError);
        expect(error).toMatchObject({ hash });
        const streamed = yield* Effect.flip(collect(store.getStream(hash)));
        expect(streamed).toBeInstanceOf(BlobStore.BlobIntegrityError);
        expect(streamed).toMatchObject({ hash, actual: sha256Hex(textEncoder.encode("altered")) });
      }),
    );

    it.effect("streams a large blob in and out, as put would store it", () =>
      Effect.gen(function* () {
        const store = yield* BlobStore.BlobStore;
        const bytes = bytesOf(3 * 1024 * 1024 + 5, 1);
        const stored = yield* store.putStream(chunked(bytes));
        expect(stored).toEqual({ hash: sha256Hex(bytes), size: bytes.length });
        expect(yield* store.put(bytes)).toBe(stored.hash);
        expect(yield* store.get(stored.hash)).toEqual(Option.some(bytes));
        expect(yield* collect(store.getStream(stored.hash))).toEqual(bytes);
        // A second streamed put of the same bytes stores nothing new.
        expect(yield* store.putStream(chunked(bytes, 1000))).toEqual(stored);
        expect((yield* listed).filter((hash) => hash === stored.hash)).toHaveLength(1);
        expect(yield* (yield* Backdoor).staged).toBe(0);
      }),
    );

    it.effect("streams small and empty blobs", () =>
      Effect.gen(function* () {
        const store = yield* BlobStore.BlobStore;
        const small = yield* store.putStream(Stream.make(textEncoder.encode("sm"), textEncoder.encode("all")));
        expect(small).toEqual({ hash: sha256Hex(textEncoder.encode("small")), size: 5 });
        expect(yield* store.get(small.hash)).toEqual(Option.some(textEncoder.encode("small")));
        const empty = yield* store.putStream(Stream.empty);
        expect(empty.size).toBe(0);
        expect(yield* collect(store.getStream(empty.hash))).toEqual(new Uint8Array(0));
      }),
    );

    it.effect("keeps nothing of a streamed put whose stream fails", () =>
      Effect.gen(function* () {
        const store = yield* BlobStore.BlobStore;
        const backdoor = yield* Backdoor;
        const before = yield* listed;
        const failing = Stream.concat(chunked(bytesOf(2 * 1024 * 1024, 2)), Stream.fail("source broke"));
        expect(yield* Effect.flip(store.putStream(failing))).toBe("source broke");
        expect(yield* listed).toEqual(before);
        expect(yield* backdoor.staged).toBe(0);
      }),
    );

    it.effect("lists what it stores, with when, and removes blobs", () =>
      Effect.gen(function* () {
        const store = yield* BlobStore.BlobStore;
        const startedAt = Date.UTC(2020, 0, 1);
        // Blobs are stamped with the Effect clock.
        yield* TestClock.setTime(Date.UTC(2021, 0, 1));
        const hash = yield* store.put(textEncoder.encode("listed"));
        const entry = (yield* Stream.runCollect(store.list)).find((candidate) => candidate.hash === hash);
        expect(entry).toBeDefined();
        expect(DateTime.toEpochMillis(entry?.storedAt ?? DateTime.makeUnsafe(0))).toBeGreaterThan(startedAt);
        yield* store.remove(hash);
        expect(Option.isSome(yield* store.get(hash))).toBe(false);
        expect(yield* listed).not.toContain(hash);
        yield* store.remove(hash);
        // Removing a streamed (chunked) blob removes all of it.
        const large = yield* store.putStream(chunked(bytesOf(2 * 1024 * 1024 + 1, 3)));
        yield* store.remove(large.hash);
        expect(yield* store.get(large.hash)).toEqual(Option.none());
      }),
    );

    it.effect("renews a stale blob's stored time when the same bytes are put again", () =>
      Effect.gen(function* () {
        const store = yield* BlobStore.BlobStore;
        const backdoor = yield* Backdoor;
        const bytes = textEncoder.encode("renewed");
        const hash = yield* store.put(bytes);
        const storedAt = Effect.map(Stream.runCollect(store.list), (all) =>
          DateTime.toEpochMillis(all.find((entry) => entry.hash === hash)?.storedAt ?? DateTime.makeUnsafe(0)),
        );
        yield* backdoor.age(hash);
        // Stored half an hour ago: fresh enough, left as it is.
        yield* TestClock.setTime(Date.parse(longAgo) + 30 * 60 * 1000);
        yield* store.put(bytes);
        expect(yield* storedAt).toBe(Date.parse(longAgo));
        // Stored years ago: a put renews it, so a sweep does not take it from under its new reference.
        yield* TestClock.setTime(Date.UTC(2025, 0, 1));
        yield* store.putStream(Stream.make(bytes));
        expect(yield* storedAt).toBeGreaterThan(Date.parse(longAgo));
        yield* backdoor.age(hash);
        yield* store.put(bytes);
        expect(yield* storedAt).toBeGreaterThan(Date.parse(longAgo));
        expect(yield* store.get(hash)).toEqual(Option.some(bytes));
      }),
    );

    it.effect("removes what interrupted puts left before a time", () =>
      Effect.gen(function* () {
        const store = yield* BlobStore.BlobStore;
        const backdoor = yield* Backdoor;
        yield* backdoor.plantAbandoned;
        expect(yield* backdoor.staged).toBeGreaterThan(0);
        yield* store.removeAbandoned(DateTime.makeUnsafe(Date.UTC(2000, 0, 1)));
        expect(yield* backdoor.staged).toBeGreaterThan(0);
        // The test clock stands at the epoch; any time after the leftover was made will do.
        yield* store.removeAbandoned(DateTime.makeUnsafe(Date.UTC(2100, 0, 1)));
        expect(yield* backdoor.staged).toBe(0);
      }),
    );
  });
});
