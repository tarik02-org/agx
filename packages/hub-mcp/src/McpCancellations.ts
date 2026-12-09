/**
 * Which calls run on this server, by key, so a 2025-era `notifications/cancelled`, which arrives in a request of its
 * own, finds the call it cancels (`McpServer`). A cancellation that overtakes its call (the two requests raced, or the
 * call runs on another replica and comes here later) is kept a while as a tombstone, and cancels the call as it starts.
 */
import * as Context from "effect/Context";
import type * as Deferred from "effect/Deferred";
import type * as Effect from "effect/Effect";

/** How a call learns that it was cancelled besides its own signal. */
export interface Cancellation {
  readonly cancelled: Deferred.Deferred<void>;
  /** Forgets the call once it is done. */
  readonly done: Effect.Effect<void>;
}

export class McpCancellations extends Context.Service<
  McpCancellations,
  {
    /** Cancels the call under `key`; `false` when none runs here, which leaves a tombstone for it. */
    readonly cancel: (key: string) => Effect.Effect<boolean>;
    /** Tracks a call under `key` until it is done; cancelled at once when a cancellation overtook it. */
    readonly track: (key: string) => Effect.Effect<Cancellation>;
  }
>()("@agx-hub/mcp/McpCancellations") {}
