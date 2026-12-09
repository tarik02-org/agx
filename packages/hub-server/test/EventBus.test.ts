import * as PgliteClient from "@effect/sql-pglite/PgliteClient";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as PubSub from "effect/PubSub";
import * as Ref from "effect/Ref";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import * as SqlClient from "effect/sql/SqlClient";
import * as TestClock from "effect/testing/TestClock";
import * as EventBus from "../src/EventBus.ts";
import { makeEventBus } from "../src/EventBusLive.ts";
import { pgTransport } from "../src/EventBusPg.ts";
import { makeMemory } from "../src/EventBusTest.ts";

/** The log table of migration `0001`, on a bare PGlite database (the bus needs nothing else). */
const createLog = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    CREATE TABLE IF NOT EXISTS bus_events (
      id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
      payload text NOT NULL,
      created_at timestamptz NOT NULL DEFAULT clock_timestamp()
    )
  `;
});

/** The PostgreSQL transport over PGlite, which implements `LISTEN`/`NOTIFY` within its one database. */
const pgliteTransport = Effect.gen(function* () {
  const client = yield* PgliteClient.PgliteClient;
  const sql = yield* SqlClient.SqlClient;
  yield* createLog;
  return pgTransport(Effect.map(client.listen(EventBus.channel), Stream.fromQueue), sql);
});

/**
 * `transport` whose listening connections can be cut: `drop` ends the current one, as a lost connection does, and the
 * bus reconnects a second later.
 */
const droppable = <E>(transport: EventBus.Transport<E>) =>
  Effect.gen(function* () {
    const cut = yield* PubSub.unbounded<void>();
    const connections = yield* SubscriptionRef.make(0);
    const wrapped: EventBus.Transport<E> = {
      ...transport,
      listen: Effect.gen(function* () {
        yield* SubscriptionRef.update(connections, (n) => n + 1);
        const cuts = yield* PubSub.subscribe(cut);
        const deliveries = yield* transport.listen;
        return Stream.interruptWhen(deliveries, PubSub.take(cuts));
      }),
    };
    return { transport: wrapped, drop: PubSub.publish(cut, undefined), connections };
  });

const configChanged = EventBus.Event.cases.ConfigChanged.make({ organizationId: "org-a" });
const upstreamChanged = EventBus.Event.cases.UpstreamChanged.make({ url: "http://up/mcp", list: "tools" });
const contextChanged = (launch: string) =>
  EventBus.Event.cases.ContextChanged.make({
    context: { userId: "u", clientId: "cli", apiTokenId: "tok", oauthClientId: null, launch },
  });

/** Waits for the bus to hold `count` listening connections. */
const connected = (connections: SubscriptionRef.SubscriptionRef<number>, count: number) =>
  SubscriptionRef.changes(connections).pipe(
    Stream.filter((n) => n >= count),
    Stream.runHead,
    Effect.timeout("10 seconds"),
  );

describe("EventBus", () => {
  it.layer(PgliteClient.layer())((it) => {
    it.effect("carries an event from one instance to every instance on the same database, itself included", () =>
      Effect.gen(function* () {
        const transport = yield* pgliteTransport;
        const first = yield* makeEventBus(transport);
        const second = yield* makeEventBus(transport);
        const heardByFirst = yield* first.subscribe;
        const heardBySecond = yield* second.subscribe;

        yield* first.publish(configChanged);
        expect(yield* PubSub.take(heardBySecond)).toEqual(configChanged);
        expect(yield* PubSub.take(heardByFirst)).toEqual(configChanged);

        yield* second.publish(upstreamChanged);
        expect(yield* PubSub.take(heardByFirst)).toEqual(upstreamChanged);
        expect(yield* PubSub.take(heardBySecond)).toEqual(upstreamChanged);
      }).pipe(Effect.scoped, TestClock.withLive),
    );

    it.effect("ignores a payload that is not an event", () =>
      Effect.gen(function* () {
        const client = yield* PgliteClient.PgliteClient;
        const bus = yield* makeEventBus(yield* pgliteTransport);
        const heard = yield* bus.subscribe;
        yield* client.notify(EventBus.channel, "not an event");
        yield* client.notify(EventBus.channel, "12 34 not an event either");
        yield* bus.publish(configChanged);
        expect(yield* PubSub.take(heard)).toEqual(configChanged);
      }).pipe(Effect.scoped, TestClock.withLive),
    );

    it.effect("replays from the log what another replica published while its listener was away, once each", () =>
      Effect.gen(function* () {
        const base = yield* pgliteTransport;
        const cut = yield* droppable(base);
        const away = yield* makeEventBus(cut.transport);
        const other = yield* makeEventBus(base);
        const heard = yield* away.subscribe;

        yield* other.publish(contextChanged("before"));
        expect(yield* PubSub.take(heard)).toEqual(contextChanged("before"));

        yield* cut.drop;
        // Published while nobody listens for `away`: NOTIFY reaches no one, the log keeps them.
        yield* other.publish(contextChanged("missed-1"));
        yield* other.publish(contextChanged("missed-2"));
        yield* connected(cut.connections, 2);

        expect(yield* PubSub.take(heard)).toEqual(contextChanged("missed-1"));
        expect(yield* PubSub.take(heard)).toEqual(contextChanged("missed-2"));
        yield* other.publish(contextChanged("after"));
        expect(yield* PubSub.take(heard)).toEqual(contextChanged("after"));
        // Neither a Resync nor a second copy of what was heard live ("before", inside the replay's slack).
        expect(yield* PubSub.take(heard).pipe(Effect.timeoutOption("300 millis"))).toEqual(Option.none());
      }).pipe(Effect.scoped, TestClock.withLive),
    );

    it.effect("resyncs when the log was pruned past where its listener stood", () =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const base = yield* pgliteTransport;
        const cut = yield* droppable(base);
        const away = yield* makeEventBus(cut.transport);
        const other = yield* makeEventBus(base);
        const heard = yield* away.subscribe;

        yield* other.publish(contextChanged("seen"));
        expect(yield* PubSub.take(heard)).toEqual(contextChanged("seen"));
        yield* cut.drop;
        yield* other.publish(contextChanged("pruned"));
        yield* other.publish(contextChanged("kept"));
        // The cleanup worker pruned everything up to "pruned", as if the listener had been away for over an hour.
        yield* sql`DELETE FROM bus_events WHERE payload NOT LIKE '%"kept"%'`;
        yield* sql`UPDATE bus_events SET created_at = clock_timestamp() + interval '1 hour'`;
        yield* connected(cut.connections, 2);

        expect(yield* PubSub.take(heard)).toEqual(EventBus.Event.cases.Resync.make({}));
      }).pipe(Effect.scoped, TestClock.withLive),
    );
  });

  it.effect("hands out Resync when its listener reconnects over a transport without a log", () =>
    Effect.gen(function* () {
      const sent = yield* PubSub.unbounded<string>();
      const connections = yield* Ref.make(0);
      // The first connection drops right after the first payload; the second one stays.
      const transport: EventBus.Transport<never> = {
        notify: (payload) => PubSub.publish(sent, payload).pipe(Effect.asVoid),
        listen: Effect.gen(function* () {
          const count = yield* Ref.updateAndGet(connections, (n) => n + 1);
          const subscription = yield* PubSub.subscribe(sent);
          const payloads = Stream.fromSubscription(subscription).pipe(
            Stream.map((payload): EventBus.Delivery => ({ id: null, at: null, payload })),
          );
          return count === 1 ? Stream.take(payloads, 1) : payloads;
        }),
      };
      const bus = yield* makeEventBus(transport);
      const heard = yield* bus.subscribe;
      yield* bus.publish(configChanged);
      expect(yield* PubSub.take(heard)).toEqual(configChanged);
      expect(yield* PubSub.take(heard)).toEqual(EventBus.Event.cases.Resync.make({}));
      yield* bus.publish(upstreamChanged);
      expect(yield* PubSub.take(heard)).toEqual(upstreamChanged);
      expect(yield* Ref.get(connections)).toBe(2);
    }).pipe(Effect.scoped, TestClock.withLive),
  );

  it.effect("delivers within the process in memory", () =>
    Effect.gen(function* () {
      const bus = yield* makeMemory();
      const heard = yield* bus.subscribe;
      yield* bus.publish(configChanged);
      expect(yield* PubSub.take(heard)).toEqual(configChanged);
    }).pipe(Effect.scoped),
  );
});
