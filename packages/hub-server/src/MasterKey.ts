import * as Config from "effect/Config";
import * as Context from "effect/Context";
import * as Aead from "effect/crypto/Aead";
import * as Effect from "effect/Effect";
import * as Base64 from "effect/encoding/Base64";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";

export class InvalidMasterKey extends Schema.TaggedError<InvalidMasterKey>()("InvalidMasterKey", {
  message: Schema.String,
}) {}

/**
 * The deployment's one key for data at rest. `keyVersion` is written into every envelope, so a later rotation can add
 * keys by version without rewriting stored values.
 */
export class MasterKey extends Context.Service<
  MasterKey,
  {
    readonly keyVersion: number;
    readonly key: Aead.Key<Aead.AesGcm>;
  }
>()("@agx-hub/server/MasterKey") {}

/** The version of the key read from `AGX_HUB_MASTER_KEY`; the first and so far only one. */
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

/** Reads `AGX_HUB_MASTER_KEY`: 32 random bytes in standard base64, for example from `openssl rand -base64 32`. */
export const make = Effect.fn("MasterKey.make")(function* () {
  const encoded = yield* Config.Redacted("AGX_HUB_MASTER_KEY");
  const bytes = yield* Effect.fromResult(Base64.decode(Redacted.value(encoded).trim())).pipe(
    Effect.mapError(() => new InvalidMasterKey({ message: "AGX_HUB_MASTER_KEY is not valid base64" })),
  );
  return yield* fromBytes(bytes);
});

export const layer = Layer.effect(MasterKey, make());

/** A fixed key, all `fill` bytes, for tests. */
export const layerTest = (fill = 7) => Layer.effect(MasterKey, fromBytes(new Uint8Array(keyLength).fill(fill)));
