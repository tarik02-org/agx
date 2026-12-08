/**
 * Adapts an Effect `HttpClient` to the `fetch` function the MCP SDK transports accept, so every
 * request the SDK makes goes through Effect's client: its middleware (auth headers, tracing,
 * retries), its platform backend and its test doubles.
 */
import type * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Predicate from "effect/Predicate";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as HttpMethod from "effect/http/HttpMethod";

/** The `fetch` shape the SDK transports take (`FetchLike` in both SDK packages). */
export type Fetch = (url: string | URL, init?: RequestInit) => Promise<Response>;

/**
 * The request header that names a route (see `Route`). It is agx hub's own and never leaves the process: the adapter
 * removes it before sending the request.
 */
export const routeHeader = "x-agx-hub-route";

/**
 * Takes the event-stream response of a request that carried `routeHeader`, with the header's value, and answers the
 * stream the SDK reads instead. The SDK hands every message of every stream to one handler; here a message's stream,
 * and so the request it belongs to, is still known.
 */
export type Route = <E>(tag: string, body: Stream.Stream<Uint8Array, E>) => Stream.Stream<Uint8Array, E>;

/** The SDK handed the adapter a request body it could not read. */
export class McpFetchBodyError extends Schema.TaggedError<McpFetchBodyError>()("McpFetchBodyError", {
  cause: Schema.Defect(),
}) {}

// Statuses whose web `Response` must not carry a body.
const nullBodyStatuses = new Set([101, 103, 204, 205, 304]);

const readBody = (init: RequestInit | undefined) => {
  const body = init?.body;
  if (body === undefined || body === null) {
    return Effect.undefined;
  }
  // The SDK posts `JSON.stringify(message)`; any other body is buffered through the web `Response`.
  if (Predicate.isString(body)) {
    return Effect.succeed(new TextEncoder().encode(body));
  }
  return Effect.tryPromise({
    try: () => new Response(body).bytes(),
    catch: (cause) => new McpFetchBodyError({ cause }),
  });
};

// Completes once `signal` aborts, so a stream can stop with the SDK's request.
const aborted = (signal: AbortSignal) =>
  Effect.callback<void>((resume) => {
    if (signal.aborted) {
      resume(Effect.void);
      return;
    }
    const onAbort = () => resume(Effect.void);
    signal.addEventListener("abort", onAbort, { once: true });
    return Effect.sync(() => signal.removeEventListener("abort", onAbort));
  });

const execute = Effect.fnUntraced(function* <E>(
  client: HttpClient.HttpClient.With<E, never>,
  services: Context.Context<never>,
  url: string | URL,
  init: RequestInit | undefined,
  route: Route | undefined,
) {
  const method = (init?.method ?? "GET").toUpperCase();
  const headers = new Headers(init?.headers);
  const tag = headers.get(routeHeader);
  headers.delete(routeHeader);
  const body = yield* readBody(init);
  const base = HttpClientRequest.make(HttpMethod.isHttpMethod(method) ? method : "GET")(url, { headers });
  const request =
    body === undefined ? base : HttpClientRequest.bodyUint8Array(base, body, headers.get("content-type") ?? undefined);

  // The response body outlives this effect (SSE streams stay open), so the request belongs to a
  // scope that closes when the body ends, is cancelled, or the SDK aborts the request.
  const scope = yield* Scope.make();
  const response = yield* HttpClient.withScope(client)
    .execute(request)
    .pipe(
      Scope.provide(scope),
      Effect.onError(() => Scope.close(scope, Exit.void)),
    );

  const responseHeaders = new Headers(Object.entries(response.headers));
  if (nullBodyStatuses.has(response.status) || method === "HEAD") {
    yield* Scope.close(scope, Exit.void);
    return new Response(null, { status: response.status, headers: responseHeaders });
  }
  const signal = init?.signal;
  const eventStream = responseHeaders.get("content-type")?.toLowerCase().startsWith("text/event-stream") === true;
  const received = route !== undefined && tag !== null && eventStream ? route(tag, response.stream) : response.stream;
  const stream = received.pipe(
    signal === undefined || signal === null ? (self) => self : Stream.interruptWhen(aborted(signal)),
    Stream.ensuring(Scope.close(scope, Exit.void)),
  );
  return new Response(Stream.toReadableStreamWith(stream, services), {
    status: response.status,
    headers: responseHeaders,
  });
});

/**
 * A `fetch` that sends every request through `client`, running it with `services`.
 * An aborted `init.signal` interrupts the request, or the response body once it is streaming. With `route`, the event
 * stream answering a request that carries `routeHeader` goes through it.
 */
export const fromHttpClient =
  <E>(client: HttpClient.HttpClient.With<E, never>, services: Context.Context<never>, route?: Route): Fetch =>
  (url, init) =>
    Effect.runPromiseWith(services)(execute(client, services, url, init, route), {
      signal: init?.signal ?? undefined,
    });
