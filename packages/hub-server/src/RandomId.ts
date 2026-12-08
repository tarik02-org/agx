import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as Base64Url from "effect/encoding/Base64Url";

/** `prefix` followed by `bytes` random bytes in unpadded base64url: record IDs and secrets alike. */
export const make = (prefix: string, bytes = 16): Effect.Effect<string, never, SecureRandom.SecureRandom> =>
  SecureRandom.SecureRandom.use((random) =>
    Effect.map(random.randomBytes(bytes), (value) => `${prefix}${Base64Url.encode(value)}`),
  );
