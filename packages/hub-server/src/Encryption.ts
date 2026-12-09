import * as Context from "effect/Context";
import type * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

export class EncryptionFailed extends Schema.TaggedError<EncryptionFailed>()("EncryptionFailed", {
  cause: Schema.Defect(),
}) {}

/** The key, the associated data or the ciphertext is not the one the value was encrypted with. */
export class DecryptionFailed extends Schema.TaggedError<DecryptionFailed>()("DecryptionFailed", {
  cause: Schema.optional(Schema.Defect()),
}) {}

export class MalformedEnvelope extends Schema.TaggedError<MalformedEnvelope>()("MalformedEnvelope", {
  message: Schema.String,
}) {}

export class UnknownKeyVersion extends Schema.TaggedError<UnknownKeyVersion>()("UnknownKeyVersion", {
  keyVersion: Schema.Int,
}) {}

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
    readonly decryptString: (
      envelope: Uint8Array,
      recordId: string,
    ) => Effect.Effect<string, DecryptionFailed | MalformedEnvelope | UnknownKeyVersion>;
  }
>()("@agx-hub/server/Encryption") {}
