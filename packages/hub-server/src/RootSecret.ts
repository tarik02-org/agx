/**
 * `AGX_HUB_SECRET`, the deployment's one secret. Every key agx hub uses is derived from it with HKDF-SHA-256, one per
 * purpose, so a key of one purpose tells nothing of another's and adding a purpose needs no new setting:
 *
 * - `better-auth`: Better Auth's secret, which signs sessions, cookies and OAuth state and encrypts second factors and
 *   confidential OAuth clients' secrets;
 * - `encryption`: the master key that seals credentials, OAuth tokens and approval previews (`Encryption`).
 *
 * Changing the secret changes every key: sessions end, and what was sealed under the old keys no longer opens.
 */
import * as Config from "effect/Config";
import type * as CryptoError from "effect/crypto/CryptoError";
import * as Kdf from "effect/crypto/Kdf";
import * as Effect from "effect/Effect";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";

/** `AGX_HUB_SECRET` is shorter than `minLength`. */
export class InvalidSecret extends Schema.TaggedError<InvalidSecret>()("InvalidSecret", {
  minLength: Schema.Int,
}) {
  override get message(): string {
    return `AGX_HUB_SECRET must be ${this.minLength} characters or more`;
  }
}

/** The shortest secret accepted, in characters: `openssl rand -base64 33` makes one of 44. */
export const minLength = 32;

/** What a derived key is for. */
export type Purpose = "better-auth" | "encryption";

/** How many bytes each derived key has. */
export const keyLength = 32;

const encoder = new TextEncoder();

/** Fixed, so the same secret derives the same keys on every replica and after every restart. */
const salt = encoder.encode("agx-hub");

/** Reads `AGX_HUB_SECRET`, refusing one shorter than `minLength`. */
export const config: Effect.Effect<Redacted.Redacted<string>, Config.ConfigError | InvalidSecret> = Effect.gen(
  function* () {
    const secret = yield* Config.Redacted("AGX_HUB_SECRET");
    if (Redacted.value(secret).length < minLength) {
      return yield* new InvalidSecret({ minLength });
    }
    return secret;
  },
);

/**
 * The key of `purpose`, derived from the secret. HKDF-SHA-256 of 32 bytes is always within its bounds, and WebCrypto
 * always has it: a failure is a broken runtime.
 */
export const derive = (
  secret: Redacted.Redacted<string>,
  purpose: Purpose,
): Effect.Effect<Uint8Array, CryptoError.CryptoError> =>
  Kdf.Kdf.use((kdf) =>
    kdf.derive(Kdf.hkdfSha256, encoder.encode(Redacted.value(secret)), {
      salt,
      info: encoder.encode(`agx-hub:${purpose}`),
      length: keyLength,
    }),
  ).pipe(Effect.provide(Kdf.layerWebCrypto));
