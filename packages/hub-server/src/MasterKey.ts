import * as Context from "effect/Context";
import * as Aead from "effect/crypto/Aead";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as RootSecret from "./RootSecret.ts";

export class InvalidMasterKey extends Schema.TaggedError<InvalidMasterKey>()("InvalidMasterKey", {
  message: Schema.String,
}) {}

/**
 * The deployment's one key for data at rest, derived from `AGX_HUB_SECRET` (`RootSecret`). `keyVersion` is written into every envelope, so a later rotation can add
 * keys by version without rewriting stored values.
 */
export class MasterKey extends Context.Service<
  MasterKey,
  {
    readonly keyVersion: number;
    readonly key: Aead.Key<Aead.AesGcm>;
  }
>()("@agx-hub/server/MasterKey") {}

/** The version of the key derived from `AGX_HUB_SECRET`; the first and so far only one. */
export const currentKeyVersion = 1;

const keyLength = Aead.aes256Gcm.keyLength;

export const fromBytes = Effect.fn("MasterKey.fromBytes")(function* (bytes: Uint8Array) {
  if (bytes.length !== keyLength) {
    return yield* new InvalidMasterKey({
      message: `The master key must be ${keyLength} bytes, got ${bytes.length}`,
    });
  }
  const key = yield* Aead.key(Aead.aes256Gcm, bytes).pipe(
    Effect.mapError((cause) => new InvalidMasterKey({ message: cause.message })),
  );
  return MasterKey.of({ keyVersion: currentKeyVersion, key });
});

/** The key derived from `AGX_HUB_SECRET` for encryption (`RootSecret`). */
export const make = Effect.fn("MasterKey.make")(function* () {
  const secret = yield* RootSecret.config;
  return yield* fromBytes(yield* RootSecret.derive(secret, "encryption"));
});

export const layer = Layer.effect(MasterKey, make());

/** A fixed key, all `fill` bytes, for tests. */
export const layerTest = (fill = 7) => Layer.effect(MasterKey, fromBytes(new Uint8Array(keyLength).fill(fill)));
