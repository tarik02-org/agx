import * as Aead from "effect/crypto/Aead";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as MasterKey from "./MasterKey.ts";
import { DecryptionFailed, Encryption, EncryptionFailed, MalformedEnvelope, UnknownKeyVersion } from "./Encryption.ts";

const formatVersion = 1;
const headerLength = 5;
const nonceLength = Aead.aes256Gcm.nonceLength;
const tagLength = 16;
const maxKeyVersion = 0xff_ff_ff_ff;

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder("utf-8", { fatal: true });

const makeHeader = (keyVersion: number): Uint8Array => {
  const header = new Uint8Array(headerLength);
  header[0] = formatVersion;
  new DataView(header.buffer).setUint32(1, keyVersion);
  return header;
};

const concat = (...parts: ReadonlyArray<Uint8Array>): Uint8Array => {
  const out = new Uint8Array(parts.reduce((length, part) => length + part.length, 0));
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.length;
  }
  return out;
};

const associatedData = (header: Uint8Array, recordId: string): Uint8Array =>
  concat(header, textEncoder.encode(recordId));

interface ParsedEnvelope {
  readonly header: Uint8Array;
  readonly keyVersion: number;
  readonly nonce: Uint8Array;
  readonly ciphertext: Uint8Array;
}

const parseEnvelope = (envelope: Uint8Array): Effect.Effect<ParsedEnvelope, MalformedEnvelope> => {
  if (envelope.length < headerLength + nonceLength + tagLength) {
    return Effect.fail(
      new MalformedEnvelope({
        message: `An envelope has at least ${headerLength + nonceLength + tagLength} bytes, got ${envelope.length}`,
      }),
    );
  }
  if (envelope[0] !== formatVersion) {
    return Effect.fail(new MalformedEnvelope({ message: `Unknown envelope format ${envelope[0]}` }));
  }
  return Effect.succeed({
    header: envelope.subarray(0, headerLength),
    keyVersion: new DataView(envelope.buffer, envelope.byteOffset, envelope.byteLength).getUint32(1),
    nonce: envelope.subarray(headerLength, headerLength + nonceLength),
    ciphertext: envelope.subarray(headerLength + nonceLength),
  });
};

export const makeEncryption = Effect.fn("makeEncryption")(function* () {
  const masterKey = yield* MasterKey.MasterKey;
  const aead = yield* Aead.Aead;
  const random = yield* SecureRandom.SecureRandom;
  if (!Number.isInteger(masterKey.keyVersion) || masterKey.keyVersion < 1 || masterKey.keyVersion > maxKeyVersion) {
    return yield* Effect.die(`Master key versions are 1 to ${maxKeyVersion}, got ${masterKey.keyVersion}`);
  }
  const header = makeHeader(masterKey.keyVersion);

  const encrypt = Effect.fn("Encryption.encrypt")(function* (plaintext: Uint8Array, recordId: string) {
    const nonce = yield* random.randomBytes(nonceLength);
    const ciphertext = yield* aead
      .encrypt(masterKey.key, plaintext, { nonce, aad: associatedData(header, recordId) })
      .pipe(Effect.mapError((cause) => new EncryptionFailed({ cause })));
    return concat(header, nonce, ciphertext);
  });

  const decrypt = Effect.fn("Encryption.decrypt")(function* (envelope: Uint8Array, recordId: string) {
    const parsed = yield* parseEnvelope(envelope);
    if (parsed.keyVersion !== masterKey.keyVersion) {
      return yield* new UnknownKeyVersion({ keyVersion: parsed.keyVersion });
    }
    return yield* aead
      .decrypt(masterKey.key, parsed.ciphertext, {
        nonce: parsed.nonce,
        aad: associatedData(parsed.header, recordId),
      })
      .pipe(Effect.mapError((cause) => new DecryptionFailed({ cause })));
  });

  const encryptString = (plaintext: string, recordId: string) => encrypt(textEncoder.encode(plaintext), recordId);

  const decryptString = Effect.fn("Encryption.decryptString")(function* (envelope: Uint8Array, recordId: string) {
    const bytes = yield* decrypt(envelope, recordId);
    return yield* Effect.try({
      try: () => textDecoder.decode(bytes),
      catch: (cause) => new DecryptionFailed({ cause }),
    });
  });

  return Encryption.of({ encryptString, decryptString });
});

/** WebCrypto AES-GCM and randomness; the master key stays a requirement so tests can pick theirs. */
export const EncryptionLive: Layer.Layer<Encryption, never, MasterKey.MasterKey> = Layer.effect(
  Encryption,
  makeEncryption(),
).pipe(Layer.provide(Aead.layerWebCrypto), Layer.provide(SecureRandom.layerWebCrypto));
