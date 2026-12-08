/**
 * Which calls run on this server, by key, so a 2025-era `notifications/cancelled`, which arrives in a request of its
 * own, finds the call it cancels (`McpServer`). A cancellation that overtakes its call (the two requests raced, or the
 * call runs on another replica and comes here later) is kept a while as a tombstone, and cancels the call as it starts.
 */
import * as Clock from "effect/Clock";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Ref from "effect/Ref";

/** How long a cancellation of a call that is not (yet) running here waits for it to start. */
const tombstoneMillis = 60_000;

/** How a call learns that it was cancelled besides its own signal. */
export interface Cancellation {
  readonly cancelled: Deferred.Deferred<void>;
  /** Forgets the call once it is done. */
  readonly done: Effect.Effect<void>;
}

export interface McpCancellations {
  /** Cancels the call under `key`; `false` when none runs here, which leaves a tombstone for it. */
  readonly cancel: (key: string) => Effect.Effect<boolean>;
  /** Tracks a call under `key` until it is done; cancelled at once when a cancellation overtook it. */
  readonly track: (key: string) => Effect.Effect<Cancellation>;
}

export const make: Effect.Effect<McpCancellations> = Effect.gen(function* () {
  const calls = yield* Ref.make(new Map<string, Deferred.Deferred<void>>());
  /** Until when each cancellation of a call that was not running here applies (epoch milliseconds). */
  const tombstones = yield* Ref.make(new Map<string, number>());

  const cancel = (key: string) =>
    Effect.gen(function* () {
      const found = (yield* Ref.get(calls)).get(key);
      if (found !== undefined) {
        yield* Deferred.succeed(found, undefined);
        return true;
      }
      const now = yield* Clock.currentTimeMillis;
      yield* Ref.update(tombstones, (current) => {
        const next = new Map([...current].filter(([, until]) => until > now));
        return next.set(key, now + tombstoneMillis);
      });
      return false;
    });

  const track = (key: string) =>
    Effect.gen(function* () {
      const deferred = yield* Deferred.make<void>();
      yield* Ref.update(calls, (current) => new Map(current).set(key, deferred));
      const now = yield* Clock.currentTimeMillis;
      const overtaken = yield* Ref.modify(tombstones, (current) => {
        const until = current.get(key);
        if (until === undefined) {
          return [false, current] as const;
        }
        const next = new Map(current);
        next.delete(key);
        return [until > now, next] as const;
      });
      if (overtaken) {
        yield* Deferred.succeed(deferred, undefined);
      }
      const forget = Ref.update(calls, (current) => {
        if (current.get(key) !== deferred) {
          return current;
        }
        const next = new Map(current);
        next.delete(key);
        return next;
      });
      const cancellation: Cancellation = { cancelled: deferred, done: forget };
      return cancellation;
    });

  return { cancel, track };
});
