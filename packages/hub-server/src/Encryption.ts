import * as Context from "effect/Context";
import * as CryptoError from "effect/crypto/CryptoError";
import type * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

export class EncryptionFailed extends Schema.TaggedError<EncryptionFailed>()("EncryptionFailed", {
  cause: Schema.instanceOf(CryptoError.CryptoError),
}) {
  override get message(): string {
    return "Encrypting a value failed";
  }
}

/**
 * The key, the associated data or the ciphertext is not the one the value was encrypted with (the AEAD's error), or the
 * plaintext is not UTF-8 (what `TextDecoder` threw).
 */
export class DecryptionFailed extends Schema.TaggedError<DecryptionFailed>()("DecryptionFailed", {
  cause: Schema.Union([Schema.instanceOf(CryptoError.CryptoError), Schema.Defect()]),
}) {
  override get message(): string {
    return "Decrypting a value failed";
  }
}

/** The bytes are not an envelope `Encryption` writes: shorter than one, or of another format. */
export class MalformedEnvelope extends Schema.TaggedError<MalformedEnvelope>()("MalformedEnvelope", {
  reason: Schema.Literals(["TooShort", "UnknownFormat"]),
  byteLength: Schema.Int,
  /** The envelope's first byte; absent when it is too short to tell. */
  format: Schema.optional(Schema.Int),
}) {
  override get message(): string {
    return this.reason === "TooShort"
      ? `An envelope of ${this.byteLength} bytes is too short`
      : `Unknown envelope format ${this.format}`;
  }
}

export class UnknownKeyVersion extends Schema.TaggedError<UnknownKeyVersion>()("UnknownKeyVersion", {
  keyVersion: Schema.Int,
}) {}

/** Why a sealed value does not open (`decryptString`). */
export type OpenFailure = DecryptionFailed | MalformedEnvelope | UnknownKeyVersion;

/**
 * Encrypts values at rest with AES-256-GCM under the master key. The associated data is the ID of the record the value
 * belongs to, so a ciphertext copied onto another record does not decrypt.
 *
 * `encrypt` returns a self-describing envelope (store it as `bytea`):
 *
 * | bytes | field                                  |
 * | ----- | -------------------------------------- |
 * | 1     | format, `1`                            |
 * | 4     | `key_version`, unsigned big-endian     |
 * | 12    | nonce, random per value                |
 * | rest  | ciphertext followed by the 16-byte tag |
 *
 * The 5-byte header is authenticated along with the record ID, so the key version cannot be swapped either.
 */
export class Encryption extends Context.Service<
  Encryption,
  {
    readonly encryptString: (plaintext: string, recordId: string) => Effect.Effect<Uint8Array, EncryptionFailed>;
    readonly decryptString: (envelope: Uint8Array, recordId: string) => Effect.Effect<string, OpenFailure>;
  }
>()("@agx-hub/server/Encryption") {}
