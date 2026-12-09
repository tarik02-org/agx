/**
 * Fake upstream MCP servers and a fake OAuth authorization server, on an HTTP server of their own (`layer`):
 *
 * - `/up/alpha/mcp`: `echo`, `danger` and a tool whose name MCP does not allow as is;
 * - `/up/beta/mcp`: `search_issues` and `create_issue`;
 * - `/up/tokened/mcp`: `whoami`, which answers the bearer token it was called with, whatever it is;
 * - `/up/broken/mcp`: answers every request with 500;
 * - `/up/silent/mcp`: never answers, and completes `SilentReached` when a request arrives;
 * - `/up/token-only/mcp`: wants a token and publishes no OAuth metadata;
 * - `/up/misnamed/mcp`: wants a token and publishes protected resource metadata for another resource;
 * - `/up/secure/mcp`: `whoami`, behind bearer tokens of the fake authorization server at `/as`, which publishes
 *   protected resource and authorization server metadata, registers clients, signs in without asking (redirecting
 *   straight back with a code, or refusing a client it does not know), checks PKCE, refreshes tokens (rotating the
 *   refresh token) and revokes them.
 */
import * as McpError from "@agx-hub/mcp/McpError";
import * as McpSchema from "@agx-hub/mcp/McpSchema";
import * as McpServer from "@agx-hub/mcp/McpServer";
import { makeMcpServer } from "@agx-hub/mcp/McpServerLive";
import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";
import * as Context from "effect/Context";
import * as Digest from "effect/crypto/Digest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Base64Url from "effect/encoding/Base64Url";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Headers from "effect/http/Headers";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpServer from "effect/http/HttpServer";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import * as UrlParams from "effect/http/UrlParams";

interface Code {
  readonly clientId: string;
  readonly redirectUri: string;
  readonly challenge: string;
  readonly resource: string | null;
}

export interface AsState {
  readonly clients: ReadonlyMap<string, ReadonlyArray<string>>;
  /** Every dynamic registration ever made, so a forgotten client's ID is never handed out again. */
  readonly registrations: number;
  readonly codes: ReadonlyMap<string, Code>;
  readonly accessTokens: ReadonlySet<string>;
  readonly refreshTokens: ReadonlySet<string>;
  readonly issued: number;
  readonly refreshes: number;
  /** The `resource` the last token request named. */
  readonly lastResource: string | null;
  /** Whether metadata advertises `/as/revoke`, and whether it revokes (`ok`) or answers 503 (`fail`). */
  readonly revocation: "ok" | "fail" | "absent";
  /**
   * How the authorization endpoint answers a client it does not know: an error page (`page`), as servers that will not
   * redirect to an unverified client do, or a redirect back with `error=invalid_client` (`redirect`).
   */
  readonly unknownClient: "page" | "redirect";
  /** Every revocation request, in order. */
  readonly revoked: ReadonlyArray<Revocation>;
}

export interface Revocation {
  readonly token: string;
  readonly hint: string;
  readonly clientId: string;
}

const initial: AsState = {
  clients: new Map(),
  registrations: 0,
  codes: new Map(),
  accessTokens: new Set(),
  refreshTokens: new Set(),
  issued: 0,
  refreshes: 0,
  lastResource: null,
  revocation: "ok",
  unknownClient: "page",
  revoked: [],
};

/** The fake authorization server's state, for tests to look at and change (revoke tokens, say). */
/**
 * Completed when a request reaches `/up/silent/mcp`: the caller's timeout is running by then, so a test may move the
 * test clock past it.
 */
export class SilentReached extends Context.Service<SilentReached, Deferred.Deferred<void>>()(
  "@agx-hub/server/test/FakeUpstreams/SilentReached",
) {}

export class FakeAs extends Context.Service<FakeAs, Ref.Ref<AsState>>()("@agx-hub/server/test/FakeUpstreams/FakeAs") {}

const echo = McpServer.tool({
  name: "echo",
  description: "Returns its text",
  parameters: Schema.Struct({ text: Schema.String }),
  handler: ({ text }) => Effect.succeed({ content: [McpSchema.text(`alpha: ${text}`)] }),
});

const danger = McpServer.tool({
  name: "danger",
  description: "Deletes everything",
  parameters: Schema.Struct({}),
  handler: () => Effect.succeed({ content: [McpSchema.text("deleted everything")] }),
});

const oddlyNamed = McpServer.tool({
  name: "odd name!",
  description: "Has a name with a space",
  parameters: Schema.Struct({}),
  handler: () => Effect.succeed({ content: [McpSchema.text("odd")] }),
});

const searchIssues = McpServer.tool({
  name: "search_issues",
  description: "Searches the issue tracker",
  parameters: Schema.Struct({ query: Schema.String }),
  handler: ({ query }) => Effect.succeed({ content: [McpSchema.text(`found 3 issues for ${query}`)] }),
});

const createIssue = McpServer.tool({
  name: "create_issue",
  description: "Files a new issue in the tracker",
  parameters: Schema.Struct({ title: Schema.String }),
  handler: ({ title }) =>
    title === "fail"
      ? Effect.fail(McpError.toolError("create_issue", "the tracker refused"))
      : Effect.succeed({ content: [McpSchema.text(`created ${title}`)] }),
});

const secureWhoami = McpServer.tool({
  name: "whoami",
  description: "Says which token the call came with",
  parameters: Schema.Struct({}),
  handler: () =>
    Effect.gen(function* () {
      const request = yield* HttpServerRequest.HttpServerRequest;
      const token = Headers.get(request.headers, "authorization").pipe(Option.getOrElse(() => ""));
      return { content: [McpSchema.text(token.replace(/^Bearer /, ""))] };
    }),
});

const originOf = Effect.map(HttpServerRequest.HttpServerRequest, (request) =>
  Headers.get(request.headers, "host").pipe(
    Option.map((host) => `http://${host}`),
    Option.getOrElse(() => "http://127.0.0.1"),
  ),
);

const queryOf = Effect.map(
  HttpServerRequest.HttpServerRequest,
  (request) => new URL(request.url, "http://x").searchParams,
);

const mcpServer = (
  path: HttpRouter.PathInput,
  tools: ReadonlyArray<McpServer.Tool<HttpServerRequest.HttpServerRequest>>,
) =>
  HttpRouter.use((router) =>
    Effect.gen(function* () {
      const server = yield* makeMcpServer({ name: path, version: "1.0.0" });
      yield* router.add("*", path, server.serve({ tools, clientKey: "fake" }));
    }),
  );

const securePath = "/up/secure/mcp";

const refuse = (error: string) => HttpServerResponse.jsonUnsafe({ error }, { status: 400 });

const secure = HttpRouter.use((router) =>
  Effect.gen(function* () {
    const state = yield* FakeAs;
    const server = yield* makeMcpServer({ name: "secure", version: "1.0.0" });
    yield* router.add(
      "*",
      securePath,
      Effect.gen(function* () {
        const request = yield* HttpServerRequest.HttpServerRequest;
        const origin = yield* originOf;
        const token = Headers.get(request.headers, "authorization").pipe(
          Option.map((value) => value.replace(/^Bearer\s+/i, "")),
        );
        const valid = (yield* Ref.get(state)).accessTokens;
        if (Option.isNone(token) || !valid.has(token.value)) {
          return HttpServerResponse.jsonUnsafe(
            { error: "invalid_token" },
            {
              status: 401,
              headers: {
                "www-authenticate": `Bearer resource_metadata="${origin}/.well-known/oauth-protected-resource${securePath}"`,
              },
            },
          );
        }
        return yield* server.serve({ tools: [secureWhoami], clientKey: "fake" });
      }),
    );
    yield* router.add(
      "GET",
      `/.well-known/oauth-protected-resource${securePath}`,
      Effect.map(originOf, (origin) =>
        HttpServerResponse.jsonUnsafe({
          resource: `${origin}${securePath}`,
          authorization_servers: [`${origin}/as`],
          scopes_supported: ["mcp:read"],
        }),
      ),
    );
    yield* router.add(
      "GET",
      "/.well-known/oauth-authorization-server/as",
      Effect.gen(function* () {
        const origin = yield* originOf;
        const { revocation } = yield* Ref.get(state);
        const metadata = {
          issuer: `${origin}/as`,
          authorization_endpoint: `${origin}/as/authorize`,
          token_endpoint: `${origin}/as/token`,
          registration_endpoint: `${origin}/as/register`,
          response_types_supported: ["code"],
          code_challenge_methods_supported: ["S256"],
        };
        return HttpServerResponse.jsonUnsafe(
          revocation === "absent" ? metadata : { ...metadata, revocation_endpoint: `${origin}/as/revoke` },
        );
      }),
    );
    yield* router.add(
      "POST",
      "/as/revoke",
      Effect.gen(function* () {
        const request = yield* HttpServerRequest.HttpServerRequest;
        const params = yield* Effect.orDie(request.urlParamsBody);
        const get = (name: string) => Option.getOrElse(UrlParams.getFirst(params, name), () => "");
        const token = get("token");
        const current = yield* Ref.get(state);
        const revoked = [...current.revoked, { token, hint: get("token_type_hint"), clientId: get("client_id") }];
        if (current.revocation === "fail") {
          yield* Ref.set(state, { ...current, revoked });
          return HttpServerResponse.text("revocation is down", { status: 503 });
        }
        const accessTokens = new Set(current.accessTokens);
        const refreshTokens = new Set(current.refreshTokens);
        accessTokens.delete(token);
        refreshTokens.delete(token);
        yield* Ref.set(state, { ...current, revoked, accessTokens, refreshTokens });
        return HttpServerResponse.empty({ status: 200 });
      }),
    );
    yield* router.add(
      "POST",
      "/as/register",
      Effect.gen(function* () {
        const request = yield* HttpServerRequest.HttpServerRequest;
        const body = yield* request.json.pipe(
          Effect.flatMap(Schema.decodeUnknownEffect(Schema.Struct({ redirect_uris: Schema.Array(Schema.String) }))),
          Effect.orDie,
        );
        const current = yield* Ref.get(state);
        const clientId = `client-${current.registrations + 1}`;
        yield* Ref.set(state, {
          ...current,
          registrations: current.registrations + 1,
          clients: new Map(current.clients).set(clientId, body.redirect_uris),
        });
        return HttpServerResponse.jsonUnsafe(
          { client_id: clientId, redirect_uris: body.redirect_uris, token_endpoint_auth_method: "none" },
          { status: 201 },
        );
      }),
    );
    yield* router.add(
      "GET",
      "/as/authorize",
      Effect.gen(function* () {
        const query = yield* queryOf;
        const clientId = query.get("client_id") ?? "";
        const redirectUri = query.get("redirect_uri") ?? "";
        const current = yield* Ref.get(state);
        if (!current.clients.has(clientId)) {
          if (current.unknownClient === "page") {
            return HttpServerResponse.jsonUnsafe(
              { error: "invalid_client", error_description: "no app registered as that" },
              { status: 400 },
            );
          }
          const back = new URL(redirectUri);
          back.searchParams.set("error", "invalid_client");
          back.searchParams.set("error_description", "no app registered as that");
          back.searchParams.set("state", query.get("state") ?? "");
          return HttpServerResponse.redirect(back.toString(), { status: 302 });
        }
        if (
          !(current.clients.get(clientId) ?? []).includes(redirectUri) ||
          query.get("code_challenge_method") !== "S256"
        ) {
          return HttpServerResponse.text("bad authorization request", { status: 400 });
        }
        const code = `code-${current.codes.size + 1}`;
        yield* Ref.set(state, {
          ...current,
          codes: new Map(current.codes).set(code, {
            clientId,
            redirectUri,
            challenge: query.get("code_challenge") ?? "",
            resource: query.get("resource"),
          }),
        });
        const back = new URL(redirectUri);
        back.searchParams.set("code", code);
        back.searchParams.set("state", query.get("state") ?? "");
        return HttpServerResponse.redirect(back.toString(), { status: 302 });
      }),
    );
    yield* router.add(
      "POST",
      "/as/token",
      Effect.gen(function* () {
        const request = yield* HttpServerRequest.HttpServerRequest;
        const digest = yield* Digest.Digest;
        const params = yield* Effect.orDie(request.urlParamsBody);
        const get = (name: string) => Option.getOrElse(UrlParams.getFirst(params, name), () => "");
        const current = yield* Ref.get(state);
        const issue = (next: AsState) => {
          const n = next.issued + 1;
          const tokens = { access: `at-${n}`, refresh: `rt-${n}` };
          return Ref.set(state, {
            ...next,
            issued: n,
            accessTokens: new Set(next.accessTokens).add(tokens.access),
            refreshTokens: new Set(next.refreshTokens).add(tokens.refresh),
            lastResource: get("resource") === "" ? null : get("resource"),
          }).pipe(
            Effect.as(
              HttpServerResponse.jsonUnsafe({
                access_token: tokens.access,
                token_type: "Bearer",
                expires_in: 3600,
                refresh_token: tokens.refresh,
                scope: "mcp:read",
              }),
            ),
          );
        };
        // A client the server forgot (or never registered) is refused before its grant is looked at.
        if (!current.clients.has(get("client_id"))) {
          return HttpServerResponse.jsonUnsafe({ error: "invalid_client" }, { status: 401 });
        }
        if (get("grant_type") === "authorization_code") {
          const code = current.codes.get(get("code"));
          if (code === undefined || code.clientId !== get("client_id") || code.redirectUri !== get("redirect_uri")) {
            return refuse("invalid_grant");
          }
          const challenge = Base64Url.encode(
            yield* digest.digest(Digest.sha256, new TextEncoder().encode(get("code_verifier"))),
          );
          if (challenge !== code.challenge) {
            return refuse("invalid_grant");
          }
          const codes = new Map(current.codes);
          codes.delete(get("code"));
          return yield* issue({ ...current, codes });
        }
        if (get("grant_type") === "refresh_token") {
          if (!current.refreshTokens.has(get("refresh_token"))) {
            return refuse("invalid_grant");
          }
          const refreshTokens = new Set(current.refreshTokens);
          refreshTokens.delete(get("refresh_token"));
          return yield* issue({ ...current, refreshTokens, refreshes: current.refreshes + 1 });
        }
        return refuse("unsupported_grant_type");
      }).pipe(Effect.provide(Digest.layerWebCrypto)),
    );
  }),
);

const broken = HttpRouter.use((router) =>
  router.add("*", "/up/broken/mcp", Effect.succeed(HttpServerResponse.text("down for maintenance", { status: 500 }))),
);

const silent = HttpRouter.use((router) =>
  Effect.gen(function* () {
    const reached = yield* SilentReached;
    yield* router.add("*", "/up/silent/mcp", Effect.andThen(Deferred.succeed(reached, undefined), Effect.never));
  }),
);

/** `/up/token-only/mcp`: wants a bearer token and publishes no OAuth metadata, like an API-key server. */
const tokenOnly = HttpRouter.use((router) =>
  router.add(
    "*",
    "/up/token-only/mcp",
    Effect.succeed(
      HttpServerResponse.jsonUnsafe(
        { error: "missing token" },
        { status: 401, headers: { "www-authenticate": "Bearer" } },
      ),
    ),
  ),
);

/**
 * `/up/misnamed/mcp`: wants a token and points to protected resource metadata that names another resource, which a
 * client must refuse (RFC 9728 section 3.3).
 */
const misnamed = HttpRouter.use((router) =>
  Effect.gen(function* () {
    yield* router.add(
      "*",
      "/up/misnamed/mcp",
      Effect.map(originOf, (origin) =>
        HttpServerResponse.jsonUnsafe(
          { error: "invalid_token" },
          {
            status: 401,
            headers: {
              "www-authenticate": `Bearer resource_metadata="${origin}/.well-known/oauth-protected-resource/up/misnamed/mcp"`,
            },
          },
        ),
      ),
    );
    yield* router.add(
      "GET",
      "/.well-known/oauth-protected-resource/up/misnamed/mcp",
      Effect.map(originOf, (origin) =>
        HttpServerResponse.jsonUnsafe({
          resource: "https://elsewhere.example/mcp",
          authorization_servers: [`${origin}/as`],
        }),
      ),
    );
  }),
);
/** The fake servers' state, which `routes` need. */
const layerState = Layer.mergeAll(
  Layer.effect(FakeAs, Ref.make(initial)),
  Layer.effect(SilentReached, Deferred.make<void>()),
);

/** Every fake route. */
const routes = Layer.mergeAll(
  mcpServer("/up/alpha/mcp", [echo, danger, oddlyNamed]),
  mcpServer("/up/beta/mcp", [searchIssues, createIssue]),
  mcpServer("/up/tokened/mcp", [secureWhoami]),
  broken,
  silent,
  tokenOnly,
  misnamed,
  secure,
);

/** Where the fake servers listen, e.g. `http://127.0.0.1:41234`. */
export class Origin extends Context.Service<Origin, string>()("@agx-hub/server/test/FakeUpstreams/Origin") {}

/**
 * The fake servers and `extra` routes beside them on an HTTP server of their own, with their state. Their own, not
 * agx hub's: agx hub's pooled connections to them close when its layer does, which comes first when it depends on this
 * one, so neither server's shutdown waits for the other's connections or for the test clock.
 */
export const layerWith = <E, R>(extra: Layer.Layer<never, E, R>) =>
  Layer.effect(
    Origin,
    HttpServer.addressFormattedWith((address) => Effect.succeed(address.replace("0.0.0.0", "127.0.0.1"))),
  ).pipe(
    Layer.provide(HttpRouter.serve(Layer.mergeAll(routes, extra))),
    // Fresh: `layerTest` is memoized, and agx hub's server is built from the same layer.
    Layer.provide(Layer.fresh(NodeHttpServer.layerTest)),
    Layer.provideMerge(layerState),
  );

/** The fake servers on an HTTP server of their own (`layerWith`). */
export const layer = layerWith(Layer.empty);
