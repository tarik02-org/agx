import * as Effect from "effect/Effect";
import * as Latch from "effect/Latch";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as PubSub from "effect/PubSub";
import * as Ref from "effect/Ref";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import { Event, EventBus } from "./EventBus.ts";
import type { Delivery, Position, Transport } from "./EventBus.ts";
import * as EventBusPg from "./EventBusPg.ts";

const EventJson = Schema.fromJsonString(Event);
const encodeEvent = Schema.encodeEffect(EventJson);
const decodeEvent = Schema.decodeEffect(EventJson);

/** How many heard IDs a bus remembers to skip in a replay; far more than one replay window holds. */
const rememberedIds = 50_000;

/**
 * A bus over `transport`: events published locally go out through it, and what it hears is handed to subscribers.
 * The listener runs for the lifetime of the scope and reconnects when it loses its connection, replaying what it
 * missed from the transport's log (or handing out `Resync` when it has none, or it does not reach back far enough).
 * The first listener is in place before the bus is returned, so nothing published after start is missed.
 */
export const makeEventBus = <E>(transport: Transport<E>): Effect.Effect<EventBus["Service"], never, Scope.Scope> => {
  const publish = (event: Event) =>
    encodeEvent(event).pipe(
      Effect.flatMap(transport.notify),
      Effect.catchCause((cause) => Effect.logWarning("Could not publish an event", cause)),
      Effect.withSpan("EventBus.publish", { attributes: { event: event._tag } }),
    );

  return Effect.gen(function* () {
    const hub = yield* PubSub.unbounded<Event>();
    // What this bus heard: the newest position, and recent IDs, so a replay skips what was delivered live.
    const position = yield* Ref.make<Option.Option<Position>>(Option.none());
    // Mutated in place: a copy per event would copy up to `rememberedIds` entries each time. A `Set` keeps insertion
    // order, so its first entry is the oldest.
    const heard = new Set<bigint>();
    // Where the log stood when the first listener started; what was logged before then is not this bus's business.
    const floor = yield* Ref.make(0n);

    /** Whether `id` is new, remembering it; the oldest is forgotten past `rememberedIds`. */
    const remember = (id: bigint) =>
      Effect.sync(() => {
        if (heard.has(id)) {
          return false;
        }
        heard.add(id);
        if (heard.size > rememberedIds) {
          const [oldest] = heard;
          if (oldest !== undefined) {
            heard.delete(oldest);
          }
        }
        return true;
      });

    const hear = (delivery: Delivery) =>
      Effect.gen(function* () {
        const { id, at } = delivery;
        if (id !== null) {
          if (!(yield* remember(id))) {
            return;
          }
          yield* Ref.update(position, (current) =>
            Option.isSome(current) && current.value.id >= id
              ? current
              : Option.some({ id, at: at ?? Option.match(current, { onNone: () => 0, onSome: (found) => found.at }) }),
          );
        }
        const event = yield* decodeEvent(delivery.payload);
        yield* PubSub.publish(hub, event);
      }).pipe(
        Effect.catchTag("SchemaError", (error) => Effect.logWarning("Ignored an event that does not decode", error)),
      );

    /** After a reconnect: what was published while the listener was away, or `Resync` when that is unknown. */
    const catchUp = (since: Option.Option<Position>) =>
      Effect.gen(function* () {
        const replay = transport.replay;
        if (replay === undefined || Option.isNone(since)) {
          yield* PubSub.publish(hub, Event.cases.Resync.make({}));
          return;
        }
        const missed = yield* replay(since.value, yield* Ref.get(floor));
        if (Option.isNone(missed)) {
          yield* Effect.logWarning("The event listener was away longer than the event log reaches; resyncing");
          yield* PubSub.publish(hub, Event.cases.Resync.make({}));
          return;
        }
        yield* Effect.forEach(missed.value, hear, { discard: true });
      });

    const listening = yield* Latch.make(false);
    const connections = yield* Ref.make(0);
    const once = Effect.gen(function* () {
      const before = yield* Ref.get(position);
      const payloads = yield* transport.listen;
      const count = yield* Ref.updateAndGet(connections, (n) => n + 1);
      if (count === 1) {
        // Where the log stands as the first listener starts: a later replay begins here at the earliest.
        if (transport.position !== undefined) {
          const start = yield* transport.position;
          yield* Ref.set(floor, start.id);
          yield* Ref.update(position, (current) => (Option.isSome(current) ? current : Option.some(start)));
        }
        yield* listening.open;
      } else {
        yield* catchUp(before);
      }
      yield* Stream.runForEach(payloads, hear);
    }).pipe(
      Effect.scoped,
      Effect.catchCause((cause) => Effect.logWarning("The event listener lost its connection; reconnecting", cause)),
    );
    yield* Effect.forkScoped(Effect.repeat(once, Schedule.spaced("1 second")));
    const started = yield* listening.await.pipe(Effect.timeoutOption("30 seconds"));
    if (Option.isNone(started)) {
      yield* Effect.logWarning("The event listener did not start in time; continuing without it for now");
    }

    return EventBus.of({ publish, subscribe: PubSub.subscribe(hub) });
  }).pipe(Effect.withSpan("makeEventBus"));
};

/** The bus of a deployment: over the PostgreSQL pool, across every replica. */
export const EventBusLive = Layer.effect(
  EventBus,
  Effect.flatMap(EventBusPg.transport, (transport) => makeEventBus(transport)),
);
