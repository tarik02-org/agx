import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as RootSecret from "./RootSecret.ts";
import { MasterKey, fromBytes } from "./MasterKey.ts";

/** The key derived from `AGX_HUB_SECRET` for encryption (`RootSecret`). */
export const makeMasterKey = Effect.fn("makeMasterKey")(function* () {
  const secret = yield* RootSecret.config;
  return yield* fromBytes(yield* RootSecret.derive(secret, "encryption"));
});

export const MasterKeyLive = Layer.effect(MasterKey, makeMasterKey());
