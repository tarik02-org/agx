// @effect-diagnostics experimentalApiUsage:off
// `NodeDns` is marked experimental; it is the resolver Effect has.
import type * as Client from "@agx-hub/domain/Client";
import type * as Resource from "@agx-hub/domain/Resource";
import type * as Session from "@agx-hub/domain/Session";
import type * as McpClient from "@agx-hub/mcp/McpClient";
import { makeMcpClient } from "@agx-hub/mcp/McpClientLive";
import { McpHttp } from "@agx-hub/mcp/McpHttp";
import { McpHttpLive } from "@agx-hub/mcp/McpHttpLive";
import * as NodeDns from "@effect/platform-node/NodeDns";
import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Mac from "effect/crypto/Mac";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as Base64 from "effect/encoding/Base64";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import * as SqlClient from "effect/sql/SqlClient";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import type * as Headers from "effect/http/Headers";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpServer from "effect/http/HttpServer";
import { AuthLive } from "../src/AuthLive.ts";
import * as AuthConfig from "../src/AuthConfig.ts";
import { AuthConfigTest } from "../src/AuthConfigTest.ts";
import { BlobStoreLive } from "../src/BlobStoreLive.ts";
import * as Configuration from "../src/Configuration.ts";
import { EncryptionLive } from "../src/EncryptionLive.ts";
import { EventBusTest } from "../src/EventBusTest.ts";
import { MasterKeyTest } from "../src/MasterKeyTest.ts";
import * as McpContexts from "../src/McpContexts.ts";
import * as Clients from "../src/Clients.ts";
import * as Organizations from "../src/Organizations.ts";
import * as Server from "../src/Server.ts";
import type * as ServerConfig from "../src/ServerConfig.ts";
import { ServerConfigTest } from "../src/ServerConfigTest.ts";
import type * as MemberAccess from "../src/MemberAccess.ts";
import * as TestDatabase from "./TestDatabase.ts";

/** Encryption under a fixed test master key. */
export const layerEncryption = EncryptionLive.pipe(Layer.provide(MasterKeyTest()));

/** The services over a fresh migrated PGlite database, without an HTTP server; upstream requests use `fetch`. */
export const layerServices = Server.layerServices.pipe(
  Layer.provideMerge(BlobStoreLive),
  Layer.provideMerge(Layer.mergeAll(TestDatabase.layer, layerEncryption, NodeServices.layer, EventBusTest)),
  Layer.provide(Layer.mergeAll(AuthConfigTest(), ServerConfigTest(), FetchHttpClient.layer, NodeDns.layer)),
);

/** The whole server on a random local port, over a fresh PGlite database, with its services for seeding. */
export const layerWith = (
  authConfig: Partial<AuthConfig.AuthConfig["Service"]> = {},
  serverConfig: Partial<ServerConfig.ServerConfig["Service"]> = {},
) =>
  HttpRouter.serve(Server.layerRoutes).pipe(
    Layer.provideMerge(Server.layerServices),
    Layer.provideMerge(BlobStoreLive),
    Layer.provideMerge(AuthLive),
    Layer.provideMerge(layerEncryption),
    Layer.provideMerge(Layer.mergeAll(TestDatabase.layer, NodeServices.layer, EventBusTest)),
    Layer.provide(AuthConfigTest(authConfig)),
    Layer.provide(ServerConfigTest({ version: "1.2.3", ...serverConfig })),
    Layer.provide(Layer.merge(FetchHttpClient.layer, NodeDns.layer)),
    Layer.provideMerge(NodeHttpServer.layerTest),
  );

/** The whole server on a random local port, over a fresh PGlite database, with its services for seeding. */
export const layer = layerWith();

/**
 * Inserts a user as Better Auth would after their first sign-in, optionally a member of a new organization. Rows go
 * in directly: these tests are about agx hub's code, not Better Auth's.
 */
export const seedUser = Effect.fn("TestServer.seedUser")(function* (
  id: string,
  options: { readonly organization?: { readonly id: string; readonly name: string; readonly role: Session.Role } } = {},
) {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    INSERT INTO users (id, name, email, email_verified) VALUES (${id}, ${`User ${id}`}, ${`${id}@example.com`}, true)
  `;
  const organization = options.organization;
  if (organization !== undefined) {
    yield* sql`
      INSERT INTO organizations (id, name, slug, created_at)
      VALUES (${organization.id}, ${organization.name}, ${organization.id}, now())
      ON CONFLICT DO NOTHING
    `;
    yield* sql`
      INSERT INTO members (id, organization_id, user_id, role, created_at)
      VALUES (${`${id}-${organization.id}`}, ${organization.id}, ${id}, ${organization.role}, now())
    `;
  }
  // SAFETY: the row inserted above has this ID.
  return id as Session.UserId;
});

/**
 * Signs `userId` in as a browser would be: a Better Auth session row and its signed session cookie, as the `cookie`
 * header value. Better Auth signs the cookie with HMAC-SHA256 under the auth secret (better-call's `signCookieValue`).
 */
export const signIn = Effect.fn("TestServer.signIn")(
  function* (userId: Session.UserId) {
    const sql = yield* SqlClient.SqlClient;
    const config = yield* AuthConfig.AuthConfig;
    const mac = yield* Mac.Mac;
    const token = `token-${userId}`;
    yield* sql`
    INSERT INTO sessions (id, token, user_id, expires_at, created_at, updated_at)
    VALUES (${`session-${userId}`}, ${token}, ${userId}, now() + interval '1 day', now(), now())
  `;
    const encoder = new TextEncoder();
    const key = yield* Mac.key(Mac.hmacSha256, encoder.encode(Redacted.value(config.secret)));
    const signature = Base64.encode(yield* mac.sign(key, encoder.encode(token)));
    return `better-auth.session_token=${encodeURIComponent(`${token}.${signature}`)}`;
  },
  Effect.provide(Layer.mergeAll(Mac.layerWebCrypto.pipe(Layer.provide(SecureRandom.layerWebCrypto)), AuthConfigTest())),
);

/** The test server's own address, e.g. `http://127.0.0.1:41234`. */
export const url = HttpServer.addressFormattedWith((address) =>
  Effect.succeed(address.replace("0.0.0.0", "127.0.0.1")),
);

/**
 * `makeMcpClient` through `McpHttp` over the context's `HttpClient`, as a harness connects: sending `headers` on every
 * request.
 */
export const mcpClient = ({ headers, ...options }: McpClient.Options & { readonly headers?: Headers.Input }) =>
  makeMcpClient(options).pipe(
    Effect.updateService(McpHttp, HttpClient.mapRequest(HttpClientRequest.setHeaders(headers ?? {}))),
    Effect.provide(McpHttpLive),
  );

/** A harness connected to agx hub's `/mcp` with an API token, in the launch `launch` names. */
export const connect = (
  secret: string,
  options: Omit<McpClient.Options, "url" | "headers"> & { readonly launch?: string } = {},
) => {
  const { launch, ...rest } = options;
  const authorization = `Bearer ${secret}`;
  const headers = launch === undefined ? { authorization } : { authorization, [McpContexts.launchHeader]: launch };
  return Effect.flatMap(url, (base) => mcpClient({ url: `${base}/mcp`, headers, ...rest })).pipe(
    Effect.provide(FetchHttpClient.layer),
  );
};

/**
 * A user `userId` in `organization` (by default the owner of a new `org-<userId>`) with an API token on a new client
 * (by default `<userId>-laptop`): what a harness connects with.
 */
export const harness = Effect.fn("TestServer.harness")(function* (
  userId: string,
  options: {
    readonly organization?: { readonly id: string; readonly name: string; readonly role: Session.Role };
    readonly client?: string;
    readonly manage?: boolean;
    readonly toolLoading?: Client.ToolLoading;
  } = {},
) {
  const organizations = yield* Organizations.Organizations;
  const clients = yield* Clients.Clients;
  const organization = options.organization ?? { id: `org-${userId}`, name: userId, role: "owner" };
  const id = yield* seedUser(userId, { organization });
  const membership = yield* organizations.membership(id).pipe(Effect.flatMap(Effect.fromOption), Effect.orDie);
  const client = yield* clients.create(
    id,
    {
      name: options.client ?? `${userId}-laptop`,
      manage: options.manage ?? false,
      toolLoading: options.toolLoading ?? "native",
    },
    membership.id,
  );
  const created = yield* clients.createApiToken(id, client.id, { name: "agent" });
  return {
    userId: id,
    membership,
    member: { userId: id, membership },
    secret: created.secret,
    clientId: client.id,
    clientName: client.name,
    tokenId: created.token.id,
  };
});

/**
 * An API token of the user on the chosen client (or one created by name in `organizationId`), the client given
 * `settings` first: what `Client` credentials a harness connects with.
 */
export const createToken = Effect.fn("TestServer.createToken")(function* (
  userId: Session.UserId,
  request: {
    readonly name: string;
    readonly client: Client.ClientChoice;
    readonly manage?: boolean;
    readonly toolLoading?: Client.ToolLoading;
    readonly tags?: ReadonlyArray<string>;
  },
  organizationId: Session.OrganizationId | null,
) {
  const clients = yield* Clients.Clients;
  const chosen = yield* clients.resolve(userId, request.client, organizationId);
  const { name: _name, client: _client, ...settings } = request;
  const client = Object.keys(settings).length === 0 ? chosen : yield* clients.update(userId, chosen.id, settings);
  const created = yield* clients.createApiToken(userId, client.id, { name: request.name });
  return { secret: created.secret, token: { ...created.token, client } };
});

/**
 * An owner of `organizationId`, as `userId`, for tests that set configuration up directly: what they create is the
 * organization's, or `userId`'s own when personal.
 */
export const ownerOf = (organizationId: string, userId = "test-owner"): MemberAccess.Member => ({
  // SAFETY: test fixtures name organizations and users they seeded.
  userId: userId as Session.UserId,
  membership: {
    // SAFETY: as above.
    id: organizationId as Session.OrganizationId,
    name: organizationId,
    slug: organizationId,
    role: "owner",
  },
});

/** Creates a resource of the organization (`ownerId` `null`) or a member's personal one, with an owner's rights. */
export const createResource = (organizationId: string, request: Resource.CreateResource, ownerId: string | null) =>
  Configuration.Configuration.use((configuration) =>
    configuration.createResourceAs(ownerOf(organizationId, ownerId ?? undefined), {
      // oxlint-disable-next-line typescript/no-misused-spread -- a plain decoded struct, not a class instance
      ...request,
      personal: ownerId !== null,
    }),
  );

export const updateResource = (
  organizationId: string,
  resourceId: Resource.ResourceId,
  request: Resource.UpdateResource,
) =>
  Configuration.Configuration.use((configuration) =>
    configuration.updateResourceAs(ownerOf(organizationId), resourceId, request),
  );

export const removeResource = (organizationId: string, resourceId: Resource.ResourceId) =>
  Configuration.Configuration.use((configuration) =>
    configuration.removeResourceAs(ownerOf(organizationId), resourceId),
  );
