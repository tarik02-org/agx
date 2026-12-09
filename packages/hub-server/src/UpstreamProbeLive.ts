import type * as ServerProbe from "@agx-hub/domain/ServerProbe";
import { McpHttp } from "@agx-hub/mcp/McpHttp";
import * as McpOAuth from "@agx-hub/mcp/McpOAuth";
import * as Data from "effect/Data";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import type * as Headers from "effect/http/Headers";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as ServerConfig from "./ServerConfig.ts";
import * as NetworkGuard from "./NetworkGuard.ts";
import { UpstreamProbe } from "./UpstreamProbe.ts";

/** Some servers take over 10 seconds to answer `initialize` (they start a session or a container first). */
const probeTimeout = "30 seconds";

/** The part of an `initialize` answer the probe reads. */
const InitializeAnswer = Schema.Struct({
  result: Schema.Struct({
    serverInfo: Schema.Struct({
      name: Schema.String,
      title: Schema.optional(Schema.String),
      version: Schema.optional(Schema.String),
    }),
    instructions: Schema.optional(Schema.String),
  }),
});
const decodeAnswer = Schema.decodeUnknownOption(Schema.fromJsonString(InitializeAnswer));

/** The JSON of an answer sent as JSON, or as the first `data:` event of a server-sent event stream. */
const answerOf = (contentType: string | undefined, body: string) => {
  if (contentType === undefined || !contentType.includes("text/event-stream")) {
    return decodeAnswer(body);
  }
  const data = body
    .split(/\r?\n/)
    .filter((line) => line.startsWith("data:"))
    .map((line) => line.slice(5).trim());
  return Option.firstSomeOf(data.map((line) => decodeAnswer(line)));
};

/** How a server answered the probe's `initialize`. */
type Reply = Data.TaggedEnum<{
  /** 401 or 403, with its challenge when it sent one. */
  AuthRequired: { readonly challenge: string | undefined };
  /** Another status that is not 2xx. */
  NotMcp: { readonly status: number };
  Answered: { readonly headers: Headers.Headers; readonly body: string };
}>;
const Reply = Data.taggedEnum<Reply>();

const authRequired = (response: HttpClientResponse.HttpClientResponse) =>
  Effect.succeed(Reply.AuthRequired({ challenge: response.headers["www-authenticate"] }));

/** A readable name from a URL's host: `mcp.linear.app` → `Linear`. */
export const nameFromUrl = (url: string): string => {
  const host = URL.canParse(url) ? new URL(url).hostname : url;
  const labels = host.split(".").filter((label) => !["www", "mcp", "api", "server"].includes(label));
  const main = labels.length > 1 ? labels.at(-2) : labels.at(0);
  return main === undefined || main === "" ? host : `${main.charAt(0).toUpperCase()}${main.slice(1)}`;
};

const result = (url: string, fields: Partial<ServerProbe.ProbeResult>): ServerProbe.ProbeResult => ({
  url,
  reachable: false,
  timedOut: false,
  mcp: false,
  requiresAuth: false,
  server: null,
  oauth: null,
  error: null,
  suggestedName: nameFromUrl(url),
  ...fields,
});

export const makeUpstreamProbe = Effect.fn("makeUpstreamProbe")(function* () {
  const httpClient = (yield* NetworkGuard.NetworkGuard).guard(yield* McpHttp);
  const config = yield* ServerConfig.ServerConfig;

  /**
   * How a user would sign in, when the server says: discovery falls back to guessed endpoints at the server's origin,
   * which is no sign of OAuth, so only published protected resource or authorization server metadata counts.
   */
  const oauthOf = (url: string) =>
    McpOAuth.discover(url).pipe(
      Effect.provideService(McpHttp, httpClient),
      Effect.map(({ discovery, published }): ServerProbe.ProbedOAuth | null =>
        published
          ? {
              issuer: discovery.authorizationServer.issuer,
              dynamicRegistration: discovery.authorizationServer.registration_endpoint !== undefined,
              scopes: discovery.scopesSupported,
              resourceMetadata: discovery.resource !== null,
            }
          : null,
      ),
      Effect.timeoutOption(probeTimeout),
      Effect.map(Option.getOrNull),
      Effect.catchTag("McpOAuthError", (error) =>
        Effect.as(Effect.logInfo("Probing found no usable OAuth metadata", error), null),
      ),
    );

  /** The probe's result for a 2xx answer: an MCP server's when it is an `initialize` result. */
  const initialized = Effect.fnUntraced(function* (url: string, headers: Headers.Headers, body: string) {
    const answer = answerOf(headers["content-type"], body);
    if (Option.isNone(answer)) {
      return result(url, {
        reachable: true,
        error: "It answered, but not with an MCP initialize result; check the URL (it often ends in /mcp)",
      });
    }
    const sessionId = headers["mcp-session-id"];
    if (sessionId !== undefined) {
      // Ends the session the probe opened, best effort: a server that keeps it anyway lets it expire.
      yield* httpClient
        .execute(HttpClientRequest.delete(url).pipe(HttpClientRequest.setHeaders({ "mcp-session-id": sessionId })))
        .pipe(Effect.timeoutOption("3 seconds"), Effect.ignore);
    }
    const { serverInfo, instructions } = answer.value.result;
    return result(url, {
      reachable: true,
      mcp: true,
      server: {
        name: serverInfo.name,
        title: serverInfo.title ?? null,
        version: serverInfo.version ?? null,
        instructions: instructions ?? null,
      },
      suggestedName: serverInfo.title ?? serverInfo.name,
    });
  });

  const probe = Effect.fn("UpstreamProbe.probe")(function* (url: string) {
    const request = HttpClientRequest.post(url).pipe(
      HttpClientRequest.setHeaders({ accept: "application/json, text/event-stream" }),
      HttpClientRequest.bodyJsonUnsafe({
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: {
          protocolVersion: "2025-06-18",
          capabilities: {},
          clientInfo: { name: "agx-hub", version: config.version },
        },
      }),
    );
    const replied = yield* httpClient.execute(request).pipe(
      Effect.flatMap(
        HttpClientResponse.matchStatus({
          401: authRequired,
          403: authRequired,
          "2xx": (response) => Effect.map(response.text, (body) => Reply.Answered({ headers: response.headers, body })),
          orElse: (response) => Effect.succeed(Reply.NotMcp({ status: response.status })),
        }),
      ),
      Effect.timeoutOption(probeTimeout),
      Effect.map(
        Option.match({
          onNone: () => Result.fail({ message: `no answer within ${probeTimeout}`, timedOut: true }),
          onSome: Result.succeed,
        }),
      ),
      // What the HTTP client says went wrong is the probe's answer to the user.
      Effect.catchTag("HttpClientError", (error) =>
        Effect.succeed(Result.fail({ message: error.message, timedOut: false })),
      ),
    );
    if (Result.isFailure(replied)) {
      return result(url, {
        timedOut: replied.failure.timedOut,
        error: `Could not reach ${url}: ${replied.failure.message}`,
      });
    }
    return yield* Reply.$match(replied.success, {
      AuthRequired: ({ challenge }) =>
        Effect.map(oauthOf(url), (oauth) =>
          result(url, {
            reachable: true,
            mcp: (challenge !== undefined && /bearer/i.test(challenge)) || oauth !== null,
            requiresAuth: true,
            oauth,
          }),
        ),
      NotMcp: ({ status }) =>
        Effect.succeed(
          result(url, {
            reachable: true,
            error: `It answered HTTP ${status}, not as an MCP server; check the URL (it often ends in /mcp)`,
          }),
        ),
      Answered: ({ headers, body }) => initialized(url, headers, body),
    });
  });

  return UpstreamProbe.of({ probe });
});

export const UpstreamProbeLive: Layer.Layer<
  UpstreamProbe,
  never,
  McpHttp | ServerConfig.ServerConfig | NetworkGuard.NetworkGuard
> = Layer.effect(UpstreamProbe, makeUpstreamProbe());
