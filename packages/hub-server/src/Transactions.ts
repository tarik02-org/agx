import * as Context from "effect/Context";
import type * as Effect from "effect/Effect";
import type * as Database from "./Database.ts";

/**
 * Runs repository operations in one database transaction: what the effect writes through repositories commits or rolls
 * back together. A transaction inside another joins it.
 */
export class Transactions extends Context.Service<
  Transactions,
  {
    readonly run: <A, E, R>(effect: Effect.Effect<A, E, R>) => Effect.Effect<A, E | Database.DatabaseError, R>;
    /**
     * Takes the advisory lock named `key` for the surrounding transaction, without waiting: `false` when another
     * transaction holds it. Replicas running the same job take it so that only one runs it at a time.
     */
    readonly tryLock: (key: string) => Effect.Effect<boolean, Database.DatabaseError>;
  }
>()("@agx-hub/server/Transactions") {}
