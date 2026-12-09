import * as Clock from "effect/Clock";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Ref from "effect/Ref";
import { McpCancellations } from "./McpCancellations.ts";
import type { Cancellation } from "./McpCancellations.ts";

/** How long a cancellation of a call that is not (yet) running here waits for it to start. */
const tombstoneMillis = 60_000;

export const makeMcpCancellations = Effect.fn("makeMcpCancellations")(function* () {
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

  return McpCancellations.of({ cancel, track });
});

export const McpCancellationsLive = Layer.effect(McpCancellations, makeMcpCancellations());
