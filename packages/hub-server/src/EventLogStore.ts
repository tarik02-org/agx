/** The event bus's log (`bus_events`), as the cleanup worker prunes it; `EventBusPg` writes and replays it. */
import * as Context from "effect/Context";
import type * as Effect from "effect/Effect";
import type * as Database from "./Database.ts";

export class EventLogStore extends Context.Service<
  EventLogStore,
  {
    /** Deletes the events logged before `before`; answers how many. */
    readonly deleteBefore: (before: Date) => Effect.Effect<number, Database.DatabaseError>;
  }
>()("@agx-hub/server/EventLogStore") {}
