import { describe, expect, it } from "@effect/vitest";
import * as Digest from "effect/crypto/Digest";
import * as Effect from "effect/Effect";
import * as Sha256 from "../src/Sha256.ts";

describe("Sha256", () => {
  it.effect("gives WebCrypto's digest and the length however the input is split into chunks", () =>
    Effect.gen(function* () {
      const bytes = Uint8Array.from({ length: 10_007 }, (_, index) => (index * 31) % 256);
      const expected = yield* Effect.flatMap(Digest.Digest, (digest) => digest.digestHex(Digest.sha256, bytes));
      for (const size of [1, 63, 64, 65, 4096]) {
        const hasher = Sha256.make();
        for (let offset = 0; offset < bytes.length; offset += size) {
          hasher.update(bytes.subarray(offset, offset + size));
        }
        expect(hasher.digestHex()).toBe(expected);
        expect(hasher.length()).toBe(bytes.length);
      }
    }).pipe(Effect.provide(Digest.layerWebCrypto)),
  );
});
