/**
 * Incremental SHA-256, for hashing blobs as they stream through the blob store: `effect/crypto` `Digest` and
 * WebCrypto take a complete buffer. Over `@noble/hashes`, which is synchronous and platform-neutral.
 */
import { sha256 } from "@noble/hashes/sha2.js";
import * as Hex from "effect/encoding/Hex";

/** A running hash: feed it chunks with `update`, then read the digest with `digest` or `digestHex`. */
export interface Hasher {
  readonly update: (bytes: Uint8Array) => void;
  /** The 32-byte digest of everything fed; read it once. */
  readonly digest: () => Uint8Array;
  readonly digestHex: () => string;
  /** How many bytes were fed. */
  readonly length: () => number;
}

export const make = (): Hasher => {
  const hash = sha256.create();
  let length = 0;
  return {
    update: (bytes) => {
      hash.update(bytes);
      length += bytes.length;
    },
    digest: () => hash.digest(),
    digestHex: () => Hex.encode(hash.digest()),
    length: () => length,
  };
};
