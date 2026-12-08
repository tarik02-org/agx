import * as PgClient from "@effect/sql-pg/PgClient";
import * as Config from "effect/Config";
import * as Effect from "effect/Effect";
import type * as Layer from "effect/Layer";
import * as Migrator from "effect/sql/Migrator";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import * as SqlError from "effect/sql/SqlError";
import * as Migrations from "./Migrations.ts";

/**
 * Applies the loader's pending migrations in one transaction. The core `Migrator` rather than `PgMigrator`: the latter
 * only adds a `pg_dump` schema dump, which needs a child process and node APIs the server does not use.
 */
export const migrateWith = (
  loader: Migrator.Loader,
): Effect.Effect<
  ReadonlyArray<readonly [id: number, name: string]>,
  Migrator.MigrationError | SqlError.SqlError,
  SqlClient.SqlClient
> => Migrator.make({})({ loader });

/** Every pending Effect migration; `Auth.migrate` runs it after Better Auth's own migrations. */
export const migrate = migrateWith(Migrations.loader);

const MigrationState = Schema.Tuple([
  Schema.Struct({
    ledger: Schema.Boolean,
    legacy_auth_tables: Schema.Boolean,
  }),
]);
const LatestMigration = Schema.Tuple([Schema.Struct({ latest: Schema.NullOr(Schema.Int) })]);

/**
 * Fails, changing nothing, on a database the squashed migrations cannot bring on: one that recorded some of the
 * migrations before `Migrations.baseline` but not all, or that has Better Auth's tables under their names from before
 * them (`"user"`) without any migration recorded. An empty database, and one migrated up to the baseline or past it,
 * pass. The baseline would fail on such a database's tables anyway; this says why, before Better Auth touches them.
 */
export const ensureMigratable: Effect.Effect<void, Migrator.MigrationError | SqlError.SqlError, SqlClient.SqlClient> =
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    // The database answers these queries one row each; anything else is a broken database.
    const [state] = yield* sql`
      SELECT
        to_regclass('public.effect_sql_migrations') IS NOT NULL AS ledger,
        to_regclass('public."user"') IS NOT NULL AS legacy_auth_tables
    `.pipe(Effect.flatMap(Schema.decodeUnknownEffect(MigrationState)), Effect.orDie);
    if (!state.ledger) {
      if (state.legacy_auth_tables) {
        return yield* new Migrator.MigrationError({
          kind: "BadState",
          message: "The database has Better Auth's tables from before the migrations but no migration recorded",
        });
      }
      return;
    }
    const [{ latest }] = yield* sql`SELECT max(migration_id) AS latest FROM effect_sql_migrations`.pipe(
      Effect.flatMap(Schema.decodeUnknownEffect(LatestMigration)),
      Effect.orDie,
    );
    if (latest !== null && latest < Migrations.baseline) {
      return yield* new Migrator.MigrationError({
        kind: "BadState",
        message:
          `The database's last migration is ${latest}; this version only migrates databases that ran all migrations ` +
          `up to ${Migrations.baseline} or none: migrate it with an agx hub build from before 0.3 first.`,
      });
    }
  }).pipe(Effect.withSpan("Database.ensureMigratable"));

/** The PostgreSQL pool from `AGX_HUB_DATABASE_URL`, without migrations. */
export const layerClient: Layer.Layer<PgClient.PgClient | SqlClient.SqlClient, Config.ConfigError | SqlError.SqlError> =
  PgClient.layerConfig({ url: Config.Redacted("AGX_HUB_DATABASE_URL") });

/** Something went wrong in the database; handlers treat it as a defect. */
export type Failure = SqlError.SqlError | Schema.SchemaError;

const isFailure = (error: unknown): error is Failure => SqlError.isSqlError(error) || Schema.isSchemaError(error);

/** Turns database failures into defects, which the API answers with 500 and logs. */
export const orDie = <A, E, R>(effect: Effect.Effect<A, E, R>): Effect.Effect<A, Exclude<E, Failure>, R> =>
  Effect.catch(effect, (error) =>
    isFailure(error)
      ? Effect.die(error)
      : // SAFETY: every error that is not a `Failure` is one of `Exclude<E, Failure>`.
        Effect.fail(error as Exclude<E, Failure>),
  );
