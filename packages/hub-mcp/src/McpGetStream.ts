/**
 * The GET stream a 2025-era client opens after `initialize`, which the SDK's stateless fallback answers with 405: the
 * list changes of a notifier's bus, as unsolicited notifications, with keep-alives. Every event has an ID, and the
 * stream opens with an ID-only priming event, so a client that loses the stream reconnects with `Last-Event-ID`; a
 * reconnecting stream first tells it that every list changed, as it may have missed changes.
 */
import type { ServerEvent, ServerEventBus } from "@modelcontextprotocol/server";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as Headers from "effect/http/Headers";
import type * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import type * as McpSchema from "./McpSchema.ts";

export interface Options {
  /** The bus whose list changes the stream carries. */
  readonly bus: ServerEventBus;
  /**
   * Holds what feeds the bus while the stream is open (a definition's `onListen`), from when it opens; the stream
   * calls the returned function as it closes.
   */
  readonly hold: (filter: McpSchema.ListenFilter) => () => void;
  readonly keepAliveMillis: number;
  /** Prefixes the stream's event IDs; only needs to be unguessable. */
  readonly streamId: string;
}

/** What the stream listens for: every list change, no resource updates (it has no way to subscribe to any). */
const filter: McpSchema.ListenFilter = {
  toolsListChanged: true,
  promptsListChanged: true,
  resourcesListChanged: true,
  resourceSubscriptions: [],
};

const methods: Partial<Record<ServerEvent["kind"], string>> = {
  tools_list_changed: "notifications/tools/list_changed",
  prompts_list_changed: "notifications/prompts/list_changed",
  resources_list_changed: "notifications/resources/list_changed",
};

const NotificationJson = Schema.fromJsonString(
  Schema.Struct({ jsonrpc: Schema.Literal("2.0"), method: Schema.String }),
);
const encodeNotification = Schema.encodeEffect(NotificationJson);

/** Whether `request` opens a GET stream rather than being one for the SDK to answer. */
export const isOpening = (request: HttpServerRequest.HttpServerRequest): boolean =>
  request.method === "GET" &&
  Headers.get(request.headers, "accept").pipe(Option.exists((accept) => accept.includes("text/event-stream")));

/** The GET stream `request` opens. */
export const respond = (
  request: HttpServerRequest.HttpServerRequest,
  options: Options,
): HttpServerResponse.HttpServerResponse => {
  const resumed = Option.isSome(Headers.get(request.headers, "last-event-id"));
  const notifications = Stream.callback<string>((queue) =>
    Effect.acquireRelease(
      Effect.sync(() => {
        const unsubscribe = options.bus.subscribe((event) => {
          const method = methods[event.kind];
          if (method !== undefined) {
            Queue.offerUnsafe(queue, method);
          }
        });
        if (resumed) {
          for (const method of Object.values(methods)) {
            if (method !== undefined) {
              Queue.offerUnsafe(queue, method);
            }
          }
        }
        const release = options.hold(filter);
        return () => {
          unsubscribe();
          release();
        };
      }),
      (release) => Effect.sync(release),
    ),
  );
  // SSE framed by hand rather than with `effect/encoding/Sse`: its encoder writes events, while this stream also
  // carries the ID-only priming event resumption starts from and keep-alive comments; the data is one line of JSON.
  const events = notifications.pipe(
    Stream.mapEffect((method) => encodeNotification({ jsonrpc: "2.0", method })),
    Stream.zipWithIndex,
    Stream.map(([data, index]) => `id: ${options.streamId}-${index + 1}\nevent: message\ndata: ${data}\n\n`),
    Stream.orDie,
  );
  const priming = Stream.make(`id: ${options.streamId}-0\ndata: \n\n`);
  const keepAlive = Stream.tick(`${options.keepAliveMillis} millis`).pipe(Stream.map(() => ": keepalive\n\n"));
  const body = Stream.concat(priming, Stream.merge(events, keepAlive)).pipe(Stream.encodeText);
  return HttpServerResponse.stream(body, {
    contentType: "text/event-stream",
    headers: { "cache-control": "no-cache, no-transform", "x-accel-buffering": "no" },
  });
};
