/**
 * Looks at an MCP server's URL before it is added (`ServerProbe`): one anonymous `initialize` over Streamable HTTP
 * tells whether it answers, speaks MCP, wants authentication, and what it calls itself; a refusal leads to OAuth
 * discovery (`McpOAuth.discover`), which tells how a user would sign in. Both go through `NetworkGuard`: a member
 * names the URL, so it may not point into agx hub's own network.
 *
 * It sends the request itself instead of going through `McpClient`: the SDK client hides the HTTP status and the
 * `WWW-Authenticate` challenge, which are exactly what the probe is after.
 */
import type * as ServerProbe from "@agx-hub/domain/ServerProbe";
import * as McpOAuth from "@agx-hub/mcp/McpOAuth";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as ServerConfig from "./ServerConfig.ts";
import * as NetworkGuard from "./NetworkGuard.ts";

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
const answerOf = (contentType: string, body: string) => {
  if (!contentType.includes("text/event-stream")) {
    return decodeAnswer(body);
  }
  const data = body
    .split(/\r?\n/)
    .filter((line) => line.startsWith("data:"))
    .map((line) => line.slice(5).trim());
  return Option.firstSomeOf(data.map((line) => decodeAnswer(line)));
};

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

export class UpstreamProbe extends Context.Service<
  UpstreamProbe,
  {
    readonly probe: (url: string) => Effect.Effect<ServerProbe.ProbeResult>;
  }
>()("@agx-hub/server/UpstreamProbe") {}

export const make = Effect.fn("UpstreamProbe.make")(function* () {
  const httpClient = (yield* NetworkGuard.NetworkGuard).guard(yield* HttpClient.HttpClient);
  const config = yield* ServerConfig.ServerConfig;

  /**
   * How a user would sign in, when the server says: discovery falls back to guessed endpoints at the server's origin,
   * which is no sign of OAuth, so only published protected resource or authorization server metadata counts.
   */
  const oauthOf = (url: string) =>
    McpOAuth.discover(url).pipe(
      Effect.provideService(HttpClient.HttpClient, httpClient),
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
    const sent = yield* httpClient.execute(request).pipe(
      Effect.flatMap((response) =>
        Effect.map(response.text, (body) => ({
          status: response.status,
          headers: response.headers,
          body,
        })),
      ),
      Effect.timeoutOption(probeTimeout),
      Effect.map(
        Option.match({
          onNone: () => Result.fail({ message: `no answer within ${probeTimeout}`, timedOut: true }),
          onSome: Result.succeed,
        }),
      ),
      Effect.catch((error) => Effect.succeed(Result.fail({ message: error.message, timedOut: false }))),
    );
    if (Result.isFailure(sent)) {
      return result(url, { timedOut: sent.failure.timedOut, error: `Could not reach ${url}: ${sent.failure.message}` });
    }
    const { status, headers, body } = sent.success;
    if (status === 401 || status === 403) {
      const challenge = headers["www-authenticate"] ?? "";
      const oauth = yield* oauthOf(url);
      return result(url, {
        reachable: true,
        mcp: /bearer/i.test(challenge) || oauth !== null,
        requiresAuth: true,
        oauth,
      });
    }
    if (status < 200 || status >= 300) {
      return result(url, {
        reachable: true,
        error: `It answered HTTP ${status}, not as an MCP server; check the URL (it often ends in /mcp)`,
      });
    }
    const answer = answerOf(headers["content-type"] ?? "", body);
    if (Option.isNone(answer)) {
      return result(url, {
        reachable: true,
        error: "It answered, but not with an MCP initialize result; check the URL (it often ends in /mcp)",
      });
    }
    const sessionId = headers["mcp-session-id"];
    if (sessionId !== undefined) {
      // Ends the session the probe opened; a server that keeps it anyway lets it expire.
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

  return UpstreamProbe.of({ probe });
});

export const layer: Layer.Layer<
  UpstreamProbe,
  never,
  HttpClient.HttpClient | ServerConfig.ServerConfig | NetworkGuard.NetworkGuard
> = Layer.effect(UpstreamProbe, make());
