/**
 * Which call an upstream server's log message (`notifications/message`) belongs to.
 *
 * MCP has no field that ties a log message to a request, but Streamable HTTP does: a server sends the messages it
 * relates to a request on that request's response stream (the SDK's `relatedRequestId`, and on 2026-07-28 the only
 * place a server sends a request's logs). `McpClient` tags each call's POST (`McpFetch.routeHeader`) and runs its
 * event stream through `routeLogs`, which hands the call's log messages to the call and keeps them from the SDK.
 *
 * A message that arrives anywhere else (the GET stream of a 2025-era connection) names no request. It goes to every
 * call in flight on the connection when they all run for one owner (one user, say), and is dropped otherwise, also
 * when the one call in flight names no owner: a pooled connection may carry calls of several users, and a log message
 * of one user's call must not reach another.
 */
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as McpSchema from "./McpSchema.ts";

const LogNotification = Schema.Struct({
  method: Schema.Literal("notifications/message"),
  params: Schema.Struct({
    level: McpSchema.LoggingLevel,
    logger: Schema.optional(Schema.String),
    data: Schema.Unknown,
  }),
});
const decodeLogNotification = Schema.decodeUnknownOption(Schema.fromJsonString(LogNotification));

/** The end of an SSE event: a blank line, with any of the three line endings SSE allows. */
const eventEnd = /\r\n\r\n|\n\n|\r\r/g;

/**
 * Splits SSE text into its raw events, each with the blank line that ends it, and the text after the last event.
 * Hand-rolled instead of `effect/encoding/Sse`: what is not a log message must reach the SDK byte for byte, including
 * the ID-only priming events and `retry:` lines its resumption depends on, which the parser drops or raises.
 */
/** Complete events, and the incomplete rest to prepend to the next chunk. */
export interface SplitEvents {
  readonly events: ReadonlyArray<string>;
  readonly rest: string;
}

export const splitEvents = (text: string): SplitEvents => {
  const events: Array<string> = [];
  let start = 0;
  for (const match of text.matchAll(eventEnd)) {
    const end = match.index + match[0].length;
    events.push(text.slice(start, end));
    start = end;
  }
  return { events, rest: text.slice(start) };
};

/** The log message a raw SSE event carries, if it carries one. */
export const logMessageOf = (event: string): Option.Option<McpSchema.LogMessage> => {
  const data = event
    .split(/\r\n|\r|\n/)
    .filter((line) => line.startsWith("data:"))
    .map((line) => line.slice(line.startsWith("data: ") ? 6 : 5))
    .join("\n");
  return data.length === 0
    ? Option.none()
    : Option.map(decodeLogNotification(data), (notification) => notification.params);
};

/**
 * An event stream with its log messages handed to `onLog` instead of passed on; every other event is passed on as it
 * came. `onLog` runs in order, before the next event is read.
 */
export const routeLogs =
  (onLog: (message: McpSchema.LogMessage) => Effect.Effect<void>) =>
  <E>(body: Stream.Stream<Uint8Array, E>): Stream.Stream<Uint8Array, E> =>
    body.pipe(
      Stream.decodeText,
      Stream.mapAccum(
        () => "",
        (buffer, chunk) => {
          const { events, rest } = splitEvents(buffer + chunk);
          return [rest, events] as const;
        },
        { onHalt: (rest) => (rest.length === 0 ? [] : [rest]) },
      ),
      Stream.filterEffect((event) =>
        Option.match(logMessageOf(event), {
          onNone: () => Effect.succeed(true),
          onSome: (message) => Effect.as(onLog(message), false),
        }),
      ),
      Stream.encodeText,
    );

/** A call in flight: who it runs for (`undefined`: nobody it shares with) and where its log messages go. */
export interface InFlight {
  readonly owner: string | undefined;
  readonly onLog: ((message: McpSchema.LogMessage) => Effect.Effect<void>) | undefined;
}

/**
 * Where a log message that names no call goes: every listener in flight when every call in flight runs for the same
 * owner, else nowhere (see the module docs).
 */
export const unrelatedListeners = (
  calls: ReadonlyArray<InFlight>,
): ReadonlyArray<(message: McpSchema.LogMessage) => Effect.Effect<void>> => {
  const [first] = calls;
  if (first === undefined) {
    return [];
  }
  const shared = first.owner !== undefined && calls.every((call) => call.owner === first.owner);
  return shared ? calls.flatMap((call) => (call.onLog === undefined ? [] : [call.onLog])) : [];
};
