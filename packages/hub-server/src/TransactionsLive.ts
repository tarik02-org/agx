import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import * as SqlError from "effect/sql/SqlError";
import * as SqlSchema from "effect/sql/SqlSchema";
import * as Database from "./Database.ts";
import { Transactions } from "./Transactions.ts";

export const makeTransactions = Effect.fn("makeTransactions")(function* () {
  const sql = yield* SqlClient.SqlClient;

  const findLock = SqlSchema.findAll({
    Request: Schema.String,
    Result: Schema.Struct({ locked: Schema.Boolean }),
    execute: (key) => sql`SELECT pg_try_advisory_xact_lock(hashtext(${key})) AS locked`,
  });
  const tryLock = Effect.fn("Transactions.tryLock")(function* (key: string) {
    const [lock] = yield* findLock(key);
    return lock?.locked === true;
  }, Database.failsAs("Transactions.tryLock"));

  return Transactions.of({
    run: (effect) =>
      sql
        .withTransaction(effect)
        .pipe(
          Effect.catchIf(SqlError.isSqlError, (cause) =>
            Effect.fail(new Database.DatabaseError({ operation: "Transactions.run", cause })),
          ),
        ),
    tryLock,
  });
});

export const TransactionsLive = Layer.effect(Transactions, makeTransactions());
