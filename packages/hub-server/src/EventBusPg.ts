/** The event bus's PostgreSQL transport: the `bus_events` log and `LISTEN`/`NOTIFY` on `EventBus.channel`. */
import * as PgClient from "@effect/sql-pg/PgClient";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as SqlClient from "effect/sql/SqlClient";
import * as Database from "./Database.ts";
import { channel } from "./EventBus.ts";
import type { Delivery, Transport } from "./EventBus.ts";

/** A notification's payload: `<id> <log time in epoch milliseconds> <event JSON>`. */
const parseNotification = (payload: string): Delivery => {
  const match = /^(\d+) (\d+) /.exec(payload);
  const [prefix, id, at] = match ?? [];
  return prefix === undefined || id === undefined || at === undefined
    ? { id: null, at: null, payload }
    : { id: BigInt(id), at: Number(at), payload: payload.slice(prefix.length) };
};

// IDs and times travel as text: drivers answer `bigint` columns as strings or numbers.
const LogRow = Schema.Struct({ id: Schema.BigIntFromString, at: Schema.FiniteFromString, payload: Schema.String });
const decodeLogRows = Schema.decodeUnknownEffect(Schema.Array(LogRow));
const PositionRow = Schema.Struct({ id: Schema.BigIntFromString, at: Schema.FiniteFromString });
const decodePositionRows = Schema.decodeUnknownEffect(Schema.Array(PositionRow));
const OldestRow = Schema.Struct({
  id: Schema.NullOr(Schema.BigIntFromString),
  at: Schema.NullOr(Schema.FiniteFromString),
});
const decodeOldestRows = Schema.decodeUnknownEffect(Schema.Array(OldestRow));

/**
 * The transport over a PostgreSQL database: an insert into `bus_events` that `pg_notify`s on `channel` in the same
 * statement, a listener on `channel` (`listen`, one reserved connection that `LISTEN`s), and the log to replay from.
 */
export const pgTransport = <E>(
  listen: Effect.Effect<Stream.Stream<string, E>, E, Scope.Scope>,
  sql: SqlClient.SqlClient,
): Transport<E | Database.DatabaseError> => {
  const stamp = sql.literal(`((extract(epoch FROM created_at) * 1000)::bigint)::text`);
  return {
    notify: (payload) =>
      sql`
        WITH logged AS (INSERT INTO bus_events (payload) VALUES (${payload}) RETURNING id, created_at, payload)
        SELECT pg_notify(${channel}, id::text || ' ' || ${stamp} || ' ' || payload) FROM logged
      `.pipe(Effect.asVoid, Database.failsAs("EventBusPg.notify")),
    listen: Effect.map(listen, Stream.map(parseNotification)),
    position: Effect.flatMap(
      sql`
        SELECT coalesce(max(id), 0)::text AS id, ((extract(epoch FROM clock_timestamp()) * 1000)::bigint)::text AS at
        FROM bus_events
      `,
      decodePositionRows,
    ).pipe(
      Effect.map((rows) => ({ id: rows[0]?.id ?? 0n, at: rows[0]?.at ?? 0 })),
      Database.failsAs("EventBusPg.position"),
    ),
    replay: (from, floor) =>
      Effect.gen(function* () {
        const since = DateTime.toDateUtc(DateTime.makeUnsafe(from.at - 60_000));
        const [oldest] = yield* Effect.flatMap(
          sql`
            SELECT id::text AS id, ${stamp} AS at FROM bus_events WHERE id = (SELECT min(id) FROM bus_events)
          `,
          decodeOldestRows,
        );
        // Pruned past `from`: the oldest event left is newer than it, and not just the next one after it.
        if (
          oldest?.id !== null &&
          oldest?.id !== undefined &&
          oldest.at !== null &&
          oldest.id > from.id + 1n &&
          oldest.at > from.at
        ) {
          return Option.none();
        }
        const rows = yield* Effect.flatMap(
          sql`
            SELECT id::text AS id, ${stamp} AS at, payload FROM bus_events
            WHERE id > ${floor} AND (id > ${from.id} OR created_at >= ${since})
            ORDER BY id
          `,
          decodeLogRows,
        );
        return Option.some(rows.map((row): Delivery => ({ id: row.id, at: row.at, payload: row.payload })));
      }).pipe(Database.failsAs("EventBusPg.replay")),
  };
};

/** The transport over the deployment's PostgreSQL pool, listening on a connection of its own. */
export const transport = Effect.gen(function* () {
  const client = yield* PgClient.PgClient;
  const sql = yield* SqlClient.SqlClient;
  const listen = Effect.map(client.listen(channel), (queue) =>
    Stream.fromQueue(queue).pipe(Stream.map((note) => note.payload)),
  );
  return pgTransport(listen, sql);
});
