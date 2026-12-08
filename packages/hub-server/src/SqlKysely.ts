import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as SqlClient from "effect/sql/SqlClient";
import type * as SqlConnection from "effect/sql/SqlConnection";
import type * as SqlError from "effect/sql/SqlError";
import { PostgresAdapter, PostgresIntrospector, PostgresQueryCompiler } from "kysely";
import type { DatabaseConnection, Dialect, Driver, QueryResult, TransactionSettings, CompiledQuery } from "kysely";

/**
 * A Kysely dialect whose queries run on the deployment's Effect `SqlClient`, so Better Auth (which talks to databases
 * through Kysely) shares the server's one connection pool and configuration, and runs on PGlite in tests.
 *
 * Each Kysely connection is an Effect connection held through `SqlClient.reserve` until Kysely releases it, so a Kysely
 * transaction (`BEGIN` … `COMMIT` on one connection) stays on one PostgreSQL session. Hand-rolled because Effect has no
 * Kysely integration; Kysely calls the driver with promises, which run the Effects on the context `make` captured.
 */

/** What a statement answers, from `executeRaw`: `pg` reports `rowCount`, PGlite `affectedRows`. */
const RawResult = Schema.Struct({
  // Rows go to Kysely as the database answered them; it types them by the query it compiled.
  rows: Schema.Array(Schema.Any),
  rowCount: Schema.optional(Schema.NullOr(Schema.Int)),
  affectedRows: Schema.optional(Schema.Int),
});

const decodeRawResult = Schema.decodeUnknownEffect(RawResult);

class ReservedConnection implements DatabaseConnection {
  readonly connection: SqlConnection.Connection;
  readonly scope: Scope.Closeable;
  readonly run: <A>(effect: Effect.Effect<A, SqlError.SqlError | Schema.SchemaError>) => Promise<A>;

  constructor(
    connection: SqlConnection.Connection,
    scope: Scope.Closeable,
    run: <A>(effect: Effect.Effect<A, SqlError.SqlError | Schema.SchemaError>) => Promise<A>,
  ) {
    this.connection = connection;
    this.scope = scope;
    this.run = run;
  }

  executeQuery<R>(compiledQuery: CompiledQuery): Promise<QueryResult<R>> {
    return this.run(
      this.connection.executeRaw(compiledQuery.sql, compiledQuery.parameters).pipe(
        Effect.flatMap(decodeRawResult),
        Effect.map((result) => {
          const affected = result.affectedRows ?? result.rowCount ?? undefined;
          // SAFETY: Kysely types rows by the query it compiled; the database answered that query.
          const rows = result.rows as Array<R>;
          return affected === undefined ? { rows } : { rows, numAffectedRows: BigInt(affected) };
        }),
      ),
    );
  }

  streamQuery<R>(): AsyncIterableIterator<QueryResult<R>> {
    // Better Auth never streams; failing loudly beats buffering a whole result behind an iterator.
    const fail = () =>
      this.run<IteratorResult<QueryResult<R>>>(
        Effect.die("SqlKysely: streaming queries are not supported; Better Auth does not stream"),
      );
    const iterator: AsyncIterableIterator<QueryResult<R>> = {
      next: fail,
      [Symbol.asyncIterator]: () => iterator,
    };
    return iterator;
  }
}

// SAFETY: Kysely only hands a driver back the connections that driver acquired.
const asReserved = (connection: DatabaseConnection): ReservedConnection => connection as ReservedConnection;

const execute = (connection: DatabaseConnection, statement: string): Promise<void> => {
  const reserved = asReserved(connection);
  return reserved.run(reserved.connection.executeRaw(statement, []).pipe(Effect.asVoid));
};

/**
 * The dialect; with `connection`, every Kysely connection is that one (held by the caller), so whatever Kysely runs
 * stays on one PostgreSQL session, the one holding the caller's session-level advisory lock.
 */
export const make = Effect.fn("SqlKysely.make")(function* (
  options: { readonly connection?: SqlConnection.Connection } = {},
) {
  const sql = yield* SqlClient.SqlClient;
  const context = yield* Effect.context<never>();
  const run = <A>(effect: Effect.Effect<A, SqlError.SqlError | Schema.SchemaError>): Promise<A> =>
    Effect.runPromiseWith(context)(effect);

  const acquire = Effect.gen(function* () {
    const scope = yield* Scope.make();
    if (options.connection !== undefined) {
      return new ReservedConnection(options.connection, scope, run);
    }
    const connection = yield* sql.reserve.pipe(
      Scope.provide(scope),
      Effect.onError((cause) => Scope.close(scope, Exit.failCause(cause))),
    );
    return new ReservedConnection(connection, scope, run);
  });

  const driver: Driver = {
    init: () => run(Effect.void),
    acquireConnection: () => run(acquire),
    beginTransaction: (connection, settings: TransactionSettings) => {
      const modes = [
        settings.isolationLevel === undefined ? undefined : `ISOLATION LEVEL ${settings.isolationLevel.toUpperCase()}`,
        settings.accessMode?.toUpperCase(),
      ].filter((mode) => mode !== undefined);
      return execute(connection, modes.length === 0 ? "BEGIN" : `BEGIN ${modes.join(" ")}`);
    },
    commitTransaction: (connection) => execute(connection, "COMMIT"),
    rollbackTransaction: (connection) => execute(connection, "ROLLBACK"),
    releaseConnection: (connection) => run(Scope.close(asReserved(connection).scope, Exit.void)),
    destroy: () => run(Effect.void),
  };

  const dialect: Dialect = {
    createDriver: () => driver,
    createQueryCompiler: () => new PostgresQueryCompiler(),
    createAdapter: () => new PostgresAdapter(),
    createIntrospector: (db) => new PostgresIntrospector(db),
  };
  return dialect;
});

export type { Dialect } from "kysely";
