/**
 * Turns `EventBus` events into the change notifications of the MCP connections this replica serves.
 *
 * Each connection, by its context key (`EventBus.contextIdentity`), has a notifier its listen streams subscribe to, and a watch:
 * what the last request under the key was served (organization, user, the upstream servers by URL, the skills by
 * source). Every request refreshes the watch. An event notifies the keys it concerns:
 *
 * | Event                     | Keys                         | Notifications                                    |
 * | ------------------------- | ---------------------------- | ------------------------------------------------ |
 * | `ContextChanged`          | that key                     | tools, prompts and resources `list_changed`      |
 * | `SelectionChanged`        | the user's, or the org's     | tools, prompts and resources `list_changed`      |
 * | `ConfigChanged`           | the organization's           | tools, prompts and resources `list_changed`      |
 * | `SkillSourceUpdated`      | the organization's           | resources `list_changed`, `resources/updated`    |
 * | `UpstreamChanged`         | those served that server     | that list's `list_changed`, after its caches go  |
 * | `UpstreamResourceUpdated` | those served that server     | `resources/updated` for the proxied URI          |
 * | `Resync`                  | every key                    | all three `list_changed`, after every cache goes |
 *
 * `CallCancelled` is no change: `McpEndpoint` hands it to the MCP server, which cancels the call if it runs here.
 *
 * Skills have no notification of their own (see `McpServer`): every `list_changed` above that names resources also
 * sends `resources/updated` for the `skill://` URIs a stream asked for, the index and every skill's files, or after a
 * `SkillSourceUpdated` those of the skills served from that source.
 *
 * Over-notifying is harmless (a client lists again and finds nothing new); missing a change is not, which is why a
 * replica that lost its listener resyncs.
 */
import * as Context from "effect/Context";
import type * as Effect from "effect/Effect";
import type * as McpServer from "@agx-hub/mcp/McpServer";
import type * as EventBus from "./EventBus.ts";

/** What the connection under a key was last served. */
export interface Watch {
  readonly organizationId: string | null;
  readonly userId: string;
  /** The upstream servers it was served, their IDs by URL. */
  readonly serverIds: ReadonlyMap<string, ReadonlyArray<string>>;
  /** The skills it was served, their served names by source ID. */
  readonly skills: ReadonlyMap<string, ReadonlyArray<string>>;
}

export class McpChanges extends Context.Service<
  McpChanges,
  {
    /** The notifier of the connection under `key`; its listen streams subscribe to it. */
    readonly notifierFor: (key: string) => Effect.Effect<McpServer.Notifier>;
    /** Records what the connection under `key` is served now. */
    readonly watch: (key: string, watch: Watch) => Effect.Effect<void>;
    /** Handles one event as if the bus delivered it (the bus consumer runs this for every event). */
    readonly dispatch: (event: EventBus.Event) => Effect.Effect<void>;
  }
>()("@agx-hub/server/McpChanges") {}
