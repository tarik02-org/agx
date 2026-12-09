import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import type * as HttpClientResponse from "effect/http/HttpClientResponse";

/**
 * The statuses GitHub's API and its container registry answer that callers tell apart. An operation declares the ones
 * it expects with `HttpClientResponse.matchStatus`; any other is an `UnexpectedStatus`.
 */

/** What the request names is not there (404). */
export class NotFound extends Schema.TaggedError<NotFound>()("NotFound", {
  method: Schema.String,
  url: Schema.String,
}) {
  override get message(): string {
    return `${this.method} ${this.url}: not found`;
  }
}

/** The request was understood but refused (422), such as a reference that does not exist to update. */
export class Unprocessable extends Schema.TaggedError<Unprocessable>()("Unprocessable", {
  method: Schema.String,
  url: Schema.String,
  /** What the server answered with, for the logs. */
  body: Schema.String,
}) {
  override get message(): string {
    return `${this.method} ${this.url}: unprocessable`;
  }
}

/** A status the operation does not expect. */
export class UnexpectedStatus extends Schema.TaggedError<UnexpectedStatus>()("UnexpectedStatus", {
  method: Schema.String,
  url: Schema.String,
  status: Schema.Int,
  /** What the server answered with, for the logs. */
  body: Schema.String,
}) {
  override get message(): string {
    return `${this.method} ${this.url}: HTTP ${this.status}`;
  }
}

/** The response's body as text, for an error's logs; empty when it cannot be read. */
const bodyOf = (response: HttpClientResponse.HttpClientResponse) =>
  response.text.pipe(Effect.catchTag("HttpClientError", () => Effect.succeed("")));

export const unexpected = Effect.fnUntraced(function* (response: HttpClientResponse.HttpClientResponse) {
  const { method, url } = response.request;
  return yield* new UnexpectedStatus({ method, url, status: response.status, body: yield* bodyOf(response) });
});

export const notFound = (response: HttpClientResponse.HttpClientResponse) =>
  Effect.fail(new NotFound({ method: response.request.method, url: response.request.url }));

export const unprocessable = Effect.fnUntraced(function* (response: HttpClientResponse.HttpClientResponse) {
  const { method, url } = response.request;
  return yield* new Unprocessable({ method, url, body: yield* bodyOf(response) });
});
