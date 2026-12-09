import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as PubSub from "effect/PubSub";
import type { Event } from "./EventBus.ts";
import { EventBus } from "./EventBus.ts";

/** A bus for one process: what is published is heard right away, by this process only. */
export const makeMemory = Effect.fn("EventBus.makeMemory")(function* () {
  const hub = yield* PubSub.unbounded<Event>();
  return EventBus.of({
    publish: (event) => PubSub.publish(hub, event).pipe(Effect.asVoid),
    subscribe: PubSub.subscribe(hub),
  });
});

export const EventBusTest: Layer.Layer<EventBus> = Layer.effect(EventBus, makeMemory());
