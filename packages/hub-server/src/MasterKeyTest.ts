import * as Layer from "effect/Layer";
import { MasterKey, fromBytes, keyLength } from "./MasterKey.ts";

/** A fixed key, all `fill` bytes, for tests. */
export const MasterKeyTest = (fill = 7) => Layer.effect(MasterKey, fromBytes(new Uint8Array(keyLength).fill(fill)));
