import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";
import * as Database from "./Database.ts";
import { EventLogStore } from "./EventLogStore.ts";

export const makeEventLogStore = Effect.fn("makeEventLogStore")(function* () {
  const sql = yield* SqlClient.SqlClient;

  const deleteBefore = Effect.fn("EventLogStore.deleteBefore")(function* (before: Date) {
    return (yield* sql`DELETE FROM bus_events WHERE created_at < ${before} RETURNING id`).length;
  }, Database.failsAs("EventLogStore.deleteBefore"));

  return EventLogStore.of({ deleteBefore });
});

export const EventLogStoreLive = Layer.effect(EventLogStore, makeEventLogStore());
