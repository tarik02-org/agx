import * as Context from "effect/Context";
import * as Aead from "effect/crypto/Aead";
import * as CryptoError from "effect/crypto/CryptoError";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

/** The bytes are no AES-256-GCM key: not `keyLength` of them, or refused by the AEAD (`cause`). */
export class InvalidMasterKey extends Schema.TaggedError<InvalidMasterKey>()("InvalidMasterKey", {
  byteLength: Schema.Int,
  cause: Schema.optional(Schema.instanceOf(CryptoError.CryptoError)),
}) {
  override get message(): string {
    return this.cause === undefined
      ? `The master key must be ${keyLength} bytes, got ${this.byteLength}`
      : `The master key of ${this.byteLength} bytes is no AES-256-GCM key`;
  }
}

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

export const keyLength = Aead.aes256Gcm.keyLength;

export const fromBytes = Effect.fn("MasterKey.fromBytes")(function* (bytes: Uint8Array) {
  if (bytes.length !== keyLength) {
    return yield* new InvalidMasterKey({ byteLength: bytes.length });
  }
  const key = yield* Aead.key(Aead.aes256Gcm, bytes).pipe(
    Effect.mapError((cause) => new InvalidMasterKey({ byteLength: bytes.length, cause })),
  );
  return MasterKey.of({ keyVersion: currentKeyVersion, key });
});
