import { describe, expect, it } from "@effect/vitest";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Effect from "effect/Effect";
import * as Base64 from "effect/encoding/Base64";
import * as Layer from "effect/Layer";
import * as Encryption from "../src/Encryption.ts";
import * as MasterKey from "../src/MasterKey.ts";

// fresh: `Encryption.layer` is one value, and the memo map `it.layer` shares would hand back the first key's instance
const withKey = (fill: number) => Layer.fresh(Encryption.layer).pipe(Layer.provide(MasterKey.layerTest(fill)));

const encryptWith = (fill: number, plaintext: string, recordId: string) =>
  Effect.gen(function* () {
    const encryption = yield* Encryption.Encryption;
    return yield* encryption.encryptString(plaintext, recordId);
  }).pipe(Effect.provide(withKey(fill)));

describe("Encryption", () => {
  it.layer(withKey(1))((it) => {
    it.effect("round-trips a value under its record id", () =>
      Effect.gen(function* () {
        const encryption = yield* Encryption.Encryption;
        const envelope = yield* encryption.encryptString("ghp_secret-token", "credential-1");
        expect(yield* encryption.decryptString(envelope, "credential-1")).toBe("ghp_secret-token");
      }),
    );

    it.effect("writes the key version and a fresh nonce into the envelope", () =>
      Effect.gen(function* () {
        const encryption = yield* Encryption.Encryption;
        const plaintext = "same";
        const first = yield* encryption.encryptString(plaintext, "id");
        const second = yield* encryption.encryptString(plaintext, "id");
        expect(first[0]).toBe(1);
        expect(new DataView(first.buffer).getUint32(1)).toBe(MasterKey.currentKeyVersion);
        expect(first.length).toBe(5 + 12 + plaintext.length + 16);
        expect(first.subarray(5, 17)).not.toEqual(second.subarray(5, 17));
      }),
    );

    it.effect("fails under another record id", () =>
      Effect.gen(function* () {
        const encryption = yield* Encryption.Encryption;
        const envelope = yield* encryption.encryptString("secret", "credential-1");
        const error = yield* Effect.flip(encryption.decryptString(envelope, "credential-2"));
        expect(error._tag).toBe("DecryptionFailed");
      }),
    );

    it.effect("fails on a tampered ciphertext", () =>
      Effect.gen(function* () {
        const encryption = yield* Encryption.Encryption;
        const envelope = yield* encryption.encryptString("secret", "credential-1");
        const tampered = envelope.slice();
        tampered.set([(tampered.at(-20) ?? 0) ^ 0x01], tampered.length - 20);
        const error = yield* Effect.flip(encryption.decryptString(tampered, "credential-1"));
        expect(error._tag).toBe("DecryptionFailed");
      }),
    );

    it.effect("rejects an envelope of another key version", () =>
      Effect.gen(function* () {
        const encryption = yield* Encryption.Encryption;
        const envelope = (yield* encryption.encryptString("secret", "id")).slice();
        new DataView(envelope.buffer).setUint32(1, 2);
        const error = yield* Effect.flip(encryption.decryptString(envelope, "id"));
        expect(error).toEqual(new Encryption.UnknownKeyVersion({ keyVersion: 2 }));
      }),
    );

    it.effect("rejects malformed envelopes", () =>
      Effect.gen(function* () {
        const encryption = yield* Encryption.Encryption;
        const short = yield* Effect.flip(encryption.decryptString(new Uint8Array(10), "id"));
        expect(short._tag).toBe("MalformedEnvelope");
        const envelope = (yield* encryption.encryptString("secret", "id")).slice();
        envelope[0] = 9;
        const format = yield* Effect.flip(encryption.decryptString(envelope, "id"));
        expect(format._tag).toBe("MalformedEnvelope");
      }),
    );

    it.effect("fails under another master key", () =>
      Effect.gen(function* () {
        const encryption = yield* Encryption.Encryption;
        const envelope = yield* encryptWith(2, "secret", "id");
        const error = yield* Effect.flip(encryption.decryptString(envelope, "id"));
        expect(error._tag).toBe("DecryptionFailed");
      }),
    );
  });
});

const fromEnv = (env: Record<string, string>) =>
  MasterKey.make().pipe(Effect.provide(ConfigProvider.layer(ConfigProvider.fromUnknown(env))));

describe("MasterKey", () => {
  it.effect("reads a base64 key of 32 bytes", () =>
    Effect.gen(function* () {
      const key = yield* fromEnv({ AGX_HUB_MASTER_KEY: Base64.encode(new Uint8Array(32).fill(3)) });
      expect(key.keyVersion).toBe(1);
      expect(String(key.key)).not.toContain("3");
    }),
  );

  it.effect("rejects a key of the wrong length", () =>
    Effect.gen(function* () {
      const error = yield* Effect.flip(fromEnv({ AGX_HUB_MASTER_KEY: Base64.encode(new Uint8Array(16)) }));
      expect(error).toBeInstanceOf(MasterKey.InvalidMasterKey);
    }),
  );

  it.effect("rejects a key that is not base64", () =>
    Effect.gen(function* () {
      const error = yield* Effect.flip(fromEnv({ AGX_HUB_MASTER_KEY: "not base64!" }));
      expect(error).toBeInstanceOf(MasterKey.InvalidMasterKey);
    }),
  );
});
