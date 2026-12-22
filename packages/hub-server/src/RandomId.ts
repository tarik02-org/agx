import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as Base64Url from "effect/encoding/Base64Url";

/** The prefix naming what a generated ID is for, always three letters and `_`. */
export type Prefix =
  | "apv_" // an approval
  | "cal_" // a background call
  | "cli_" // a client
  | "crd_" // an upstream credential or connection
  | "ctx_" // an MCP context
  | "mba_" // a batch of memory changes
  | "mem_" // a memory
  | "ofl_" // an upstream OAuth sign-in, as its `state`
  | "rul_" // a rule
  | "sec_" // a secret request
  | "tok_" // an API token
  | "upl_" // a streamed blob upload
  | "wch_"; // a background call watch

/**
 * Every ID agx hub generates: its prefix and 16 random bytes in unpadded base64url, 26 characters in all. 128 random
 * bits are as hard to guess as a secret, so an ID that is also a capability (a secret request's link, an OAuth
 * `state`) needs no other scheme.
 */
export const make = (prefix: Prefix): Effect.Effect<string, never, SecureRandom.SecureRandom> =>
  SecureRandom.SecureRandom.use((random) =>
    Effect.map(random.randomBytes(16), (value) => `${prefix}${Base64Url.encode(value)}`),
  );

/** A secret: `prefix` and 32 random bytes in unpadded base64url. */
export const secret = (prefix: string): Effect.Effect<string, never, SecureRandom.SecureRandom> =>
  SecureRandom.SecureRandom.use((random) =>
    Effect.map(random.randomBytes(32), (value) => `${prefix}${Base64Url.encode(value)}`),
  );
