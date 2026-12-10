import * as Credential from "@agx-hub/domain/Credential";
import * as HubApi from "@agx-hub/domain/HubApi";
import * as Client from "@agx-hub/domain/Client";
import * as Resource from "@agx-hub/domain/Resource";
import * as Team from "@agx-hub/domain/Team";
import type * as Session from "@agx-hub/domain/Session";
import { describe, expect, it } from "@effect/vitest";
import * as Context from "effect/Context";
import * as Digest from "effect/crypto/Digest";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import * as SqlError from "effect/sql/SqlError";
import * as TestClock from "effect/testing/TestClock";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as Headers from "effect/http/Headers";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import * as HttpApiClient from "effect/http-api/HttpApiClient";
import { AuthConfigTest } from "../src/AuthConfigTest.ts";
import * as Configuration from "../src/Configuration.ts";
import * as Clients from "../src/Clients.ts";
import * as Organizations from "../src/Organizations.ts";
import * as UpstreamCredentials from "../src/UpstreamCredentials.ts";
import { makeUpstreamCredentials } from "../src/UpstreamCredentialsLive.ts";
import * as UpstreamProbe from "../src/UpstreamProbe.ts";
import * as UpstreamAccess from "../src/UpstreamAccess.ts";
import type * as MemberAccess from "../src/MemberAccess.ts";
import * as FakeUpstreams from "./FakeUpstreams.ts";
import * as TestServer from "./TestServer.ts";

const newClient = (name: string) => Client.ClientChoice.cases.New.make({ name });

/** A user who owns an organization of their own, and it. */
const seedOwner = Effect.fn("seedOwner")(function* (id: string) {
  const userId = yield* TestServer.seedUser(id, { organization: { id: `org-${id}`, name: id, role: "owner" } });
  // SAFETY: the organization seeded above has this ID.
  return { userId, organizationId: `org-${id}` as Session.OrganizationId };
});

describe("Clients", () => {
  it.layer(TestServer.layerServices)((it) => {
    it.effect("creates, lists, renames and deletes a user's clients", () =>
      Effect.gen(function* () {
        const clients = yield* Clients.Clients;
        const { userId: alice, organizationId } = yield* seedOwner("m-alice");
        const laptop = yield* clients.create(alice, { name: "laptop" }, organizationId);
        const desktop = yield* clients.create(alice, { name: "Desktop" }, organizationId);
        expect((yield* clients.list(alice)).map((client) => client.name)).toEqual(["Desktop", "laptop"]);

        const renamed = yield* clients.update(alice, laptop.id, { name: "work-laptop" });
        expect(renamed).toMatchObject({ id: laptop.id, name: "work-laptop" });

        yield* clients.remove(alice, desktop.id);
        expect((yield* clients.list(alice)).map((client) => client.id)).toEqual([laptop.id]);
        expect((yield* clients.get(alice, desktop.id).pipe(Effect.flip))._tag).toBe("ClientNotFound");
      }),
    );

    it.effect("refuses a name the user already has, ignoring case", () =>
      Effect.gen(function* () {
        const clients = yield* Clients.Clients;
        const { userId: bob, organizationId } = yield* seedOwner("m-bob");
        const first = yield* clients.create(bob, { name: "ci" }, organizationId);
        const other = yield* clients.create(bob, { name: "other" }, organizationId);
        expect((yield* clients.create(bob, { name: "CI" }, organizationId).pipe(Effect.flip))._tag).toBe(
          "ClientNameTaken",
        );
        expect((yield* clients.update(bob, other.id, { name: "Ci" }).pipe(Effect.flip))._tag).toBe("ClientNameTaken");
        // renaming a client to its own name, in another case, is fine
        expect((yield* clients.update(bob, first.id, { name: "CI" })).name).toBe("CI");
      }),
    );

    it.effect("keeps each user's clients to themselves", () =>
      Effect.gen(function* () {
        const clients = yield* Clients.Clients;
        const carol = yield* seedOwner("m-carol");
        const { userId: dave, organizationId } = yield* seedOwner("m-dave");
        const carols = yield* clients.create(carol.userId, { name: "shared-name" }, carol.organizationId);
        // the same name is free for another user
        yield* clients.create(dave, { name: "shared-name" }, organizationId);
        expect((yield* clients.get(dave, carols.id).pipe(Effect.flip))._tag).toBe("ClientNotFound");
        expect((yield* clients.update(dave, carols.id, { name: "mine" }).pipe(Effect.flip))._tag).toBe(
          "ClientNotFound",
        );
        expect((yield* clients.remove(dave, carols.id).pipe(Effect.flip))._tag).toBe("ClientNotFound");
        expect(yield* clients.list(dave)).toHaveLength(1);
      }),
    );

    it.effect("creates no client for a user in no organization, for its credentials would act nowhere", () =>
      Effect.gen(function* () {
        const clients = yield* Clients.Clients;
        const loner = yield* TestServer.seedUser("m-loner");
        expect((yield* clients.create(loner, { name: "laptop" }, null).pipe(Effect.flip))._tag).toBe("NoOrganization");
        expect(
          (yield* TestServer.createToken(loner, { name: "ci", client: newClient("ci") }, null).pipe(Effect.flip))._tag,
        ).toBe("NoOrganization");
        expect(yield* clients.list(loner)).toEqual([]);
      }),
    );
  });
});

describe("ApiTokens", () => {
  it.layer(TestServer.layerServices)((it) => {
    it.effect("creates a token on a new client, shows its secret once and authenticates it", () =>
      Effect.gen(function* () {
        const clients = yield* Clients.Clients;
        const { userId: erin, organizationId } = yield* seedOwner("t-erin");
        const created = yield* TestServer.createToken(
          erin,
          { name: "codex", client: newClient("buildbox") },
          organizationId,
        );

        expect(created.secret.startsWith(Clients.secretPrefix)).toBe(true);
        expect(created.secret.startsWith(created.token.prefix)).toBe(true);
        expect(created.token.client.name).toBe("buildbox");
        expect((yield* clients.list(erin)).map((client) => client.id)).toEqual([created.token.client.id]);

        const tokensOf = Effect.map(clients.list(erin), (listed) => listed.flatMap((client) => client.apiTokens));
        const listed = yield* tokensOf;
        expect(listed.map((token) => token.id)).toEqual([created.token.id]);
        expect(listed[0]).not.toHaveProperty("secret");

        const holder = yield* clients.authenticate(created.secret);
        expect(Option.getOrThrow(holder)).toMatchObject({ userId: erin, client: { name: "buildbox" } });
        expect((yield* tokensOf)[0]?.lastUsedAt).not.toBeNull();
        expect(yield* clients.authenticate(`${created.secret}x`)).toEqual(Option.none());
      }),
    );

    it.effect("binds a token to an existing client, and only the user's own", () =>
      Effect.gen(function* () {
        const clients = yield* Clients.Clients;
        const { userId: frank, organizationId } = yield* seedOwner("t-frank");
        const grace = yield* seedOwner("t-grace");
        const laptop = yield* clients.create(frank, { name: "laptop" }, organizationId);
        const existing = Client.ClientChoice.cases.Existing.make({ clientId: laptop.id });

        const created = yield* TestServer.createToken(frank, { name: "claude", client: existing }, organizationId);
        expect(created.token.client.id).toBe(laptop.id);
        const stolen = yield* TestServer.createToken(
          grace.userId,
          { name: "nope", client: existing },
          grace.organizationId,
        ).pipe(Effect.flip);
        expect(stolen._tag).toBe("ClientNotFound");
      }),
    );

    it.effect("stops authenticating a revoked token, and revokes only the owner's tokens", () =>
      Effect.gen(function* () {
        const clients = yield* Clients.Clients;
        const { userId: heidi, organizationId } = yield* seedOwner("t-heidi");
        const ivan = yield* TestServer.seedUser("t-ivan");
        const created = yield* TestServer.createToken(heidi, { name: "ci", client: newClient("ci") }, organizationId);
        const clientId = created.token.client.id;

        expect((yield* clients.revokeApiToken(ivan, clientId, created.token.id).pipe(Effect.flip))._tag).toBe(
          "ClientNotFound",
        );
        yield* clients.revokeApiToken(heidi, clientId, created.token.id);
        expect(yield* clients.authenticate(created.secret)).toEqual(Option.none());
        expect((yield* clients.get(heidi, clientId)).apiTokens).toEqual([]);
        expect((yield* clients.revokeApiToken(heidi, clientId, created.token.id).pipe(Effect.flip))._tag).toBe(
          "ApiTokenNotFound",
        );
      }),
    );

    it.effect("revokes a client's tokens with the client", () =>
      Effect.gen(function* () {
        const clients = yield* Clients.Clients;
        const { userId: judy, organizationId } = yield* seedOwner("t-judy");
        const created = yield* TestServer.createToken(
          judy,
          { name: "ci", client: newClient("doomed") },
          organizationId,
        );
        yield* clients.remove(judy, created.token.client.id);
        expect(yield* clients.authenticate(created.secret)).toEqual(Option.none());
      }),
    );
  });
});

// SAFETY: test fixtures; the IDs are valid slugs.
const rid = (id: string) => id as Resource.ResourceId;

/** Releases the requests to `/test/token` that carry a refused token once two of them are waiting. */
class Barrier extends Context.Service<
  Barrier,
  { readonly arrived: Ref.Ref<number>; readonly open: Deferred.Deferred<void> }
>()("@agx-hub/server/test/Credentials.test/Barrier") {}

const layerBarrier = Layer.effect(
  Barrier,
  Effect.all({ arrived: Ref.make(0), open: Deferred.make<void>() }).pipe(Effect.map(Barrier.of)),
);

/**
 * `/test/token`: answers the bearer token when the fake authorization server issued it and it is valid; otherwise
 * holds the request at the barrier, then answers 401. So two callers that both send a token the server stopped
 * accepting both get their 401 before either can refresh.
 */
const tokenRoute = HttpRouter.use((router) =>
  Effect.gen(function* () {
    const fakeAs = yield* FakeUpstreams.FakeAs;
    const barrier = yield* Barrier;
    yield* router.add(
      "GET",
      "/test/token",
      Effect.gen(function* () {
        const request = yield* HttpServerRequest.HttpServerRequest;
        const token = Headers.get(request.headers, "authorization").pipe(
          Option.map((value) => value.replace(/^Bearer\s+/i, "")),
          Option.getOrElse(() => ""),
        );
        if ((yield* Ref.get(fakeAs)).accessTokens.has(token)) {
          return HttpServerResponse.text(token);
        }
        const arrived = yield* Ref.updateAndGet(barrier.arrived, (n) => n + 1);
        if (arrived >= 2) {
          yield* Deferred.succeed(barrier.open, undefined);
        }
        yield* Deferred.await(barrier.open);
        return HttpServerResponse.text("invalid_token", { status: 401 });
      }),
    );
  }),
);

const layerOAuth = TestServer.layer.pipe(
  Layer.provideMerge(FakeUpstreams.layerWith(tokenRoute).pipe(Layer.provideMerge(layerBarrier))),
);

/**
 * A service instance of its own over the same database, as another replica has: its own in-process locks, so only
 * the database coordinates it with the others.
 */
const replica = makeUpstreamCredentials().pipe(
  Effect.provide(
    Layer.mergeAll(AuthConfigTest(), FetchHttpClient.layer, SecureRandom.layerWebCrypto, Digest.layerWebCrypto),
  ),
);

/** An owner of a new organization with a server `id` whose auth is personal OAuth, signing in at the fake `/as`. */
const setupOAuth = Effect.fn("setupOAuth")(function* (prefix: string, redirect: Resource.OAuthRedirect = "hub") {
  const organizations = yield* Organizations.Organizations;
  const userId = yield* TestServer.seedUser(`${prefix}-owner`, {
    organization: { id: `org-${prefix}`, name: prefix, role: "owner" },
  });
  const membership = yield* organizations.membership(userId).pipe(Effect.flatMap(Effect.fromOption), Effect.orDie);
  const member: MemberAccess.Member = { userId, membership };
  const url = yield* FakeUpstreams.Origin;
  const spec = (redirect: Resource.OAuthRedirect) =>
    Resource.ResourceSpec.cases.McpServer.make({
      url: `${url}/up/secure/mcp`,
      auth: [
        Resource.McpAuthMethod.cases.OAuth.make({
          key: "oauth",
          label: "OAuth",
          settings: { clientId: null, scopes: "", redirect, loopbackPort: 33_419 },
        }),
      ],
      policy: Resource.defaultPolicy,
    });
  yield* TestServer.createResource(
    membership.id,
    {
      id: rid(prefix),
      name: `Server ${prefix}`,
      description: "",
      spec: spec(redirect),
    },
    null,
  );
  const setRedirect = (next: Resource.OAuthRedirect) =>
    TestServer.updateResource(membership.id, rid(prefix), {
      name: `Server ${prefix}`,
      description: "",
      spec: spec(next),
    });
  return { userId, member, url, resourceId: rid(prefix), setRedirect };
});

/** Follows an authorization URL to the fake provider, which redirects straight back; answers that location. */
const signIn = (authorizationUrl: string) =>
  Effect.gen(function* () {
    const client = yield* HttpClient.HttpClient;
    const response = yield* client.get(authorizationUrl);
    expect(response.status).toBe(302);
    return Headers.get(response.headers, "location").pipe(Option.getOrThrow);
  }).pipe(
    Effect.provide(FetchHttpClient.layer),
    Effect.provideService(FetchHttpClient.RequestInit, { redirect: "manual" }),
  );

/** Connects the member's personal OAuth connection to a server through `credentials`, end to end. */
const connectOAuth = Effect.fn("connectOAuth")(function* (
  credentials: UpstreamCredentials.UpstreamCredentials["Service"],
  member: MemberAccess.Member,
  resourceId: Resource.ResourceId,
) {
  const authorization = yield* credentials.authorizeConnection(member, resourceId, "default", {});
  const connected = yield* credentials.complete(member.userId, yield* signIn(authorization.authorizationUrl));
  expect(connected.credential.oauth?.connected).toBe(true);
  return {
    credential: connected.credential,
    clientId: new URL(authorization.authorizationUrl).searchParams.get("client_id"),
  };
});

/** Makes the fake provider forget a registration, as one that deletes clients does. */
const forgetAtProvider = Effect.fn("forgetAtProvider")(function* (clientId: string) {
  yield* Ref.update(yield* FakeUpstreams.FakeAs, (state) => {
    const clients = new Map(state.clients);
    clients.delete(clientId);
    return { ...state, clients };
  });
});

/** How many registrations agx hub keeps for a server. */
const keptClients = Effect.fn("keptClients")(function* (resourceId: Resource.ResourceId) {
  const sql = yield* SqlClient.SqlClient;
  const rows = yield* sql<{ readonly n: number }>`
    SELECT count(*)::int AS n FROM upstream_oauth_clients WHERE resource_id = ${resourceId}
  `;
  return rows[0]?.n ?? 0;
});

/** The status the fake provider answers an authorization URL with, without following a redirect. */
const authorizationStatus = (authorizationUrl: string) =>
  Effect.gen(function* () {
    const client = yield* HttpClient.HttpClient;
    return (yield* client.get(authorizationUrl)).status;
  }).pipe(
    Effect.provide(FetchHttpClient.layer),
    Effect.provideService(FetchHttpClient.RequestInit, { redirect: "manual" }),
  );

/** GETs `/test/token` through a credential's middleware; answers the token the request was let through with. */
const tokenThrough = (transform: UpstreamAccess.Transform, url: string) =>
  Effect.gen(function* () {
    const client = transform(yield* HttpClient.HttpClient);
    const response = yield* client.get(`${url}/test/token`);
    expect(response.status).toBe(200);
    return yield* response.text;
  }).pipe(Effect.provide(FetchHttpClient.layer));

describe("UpstreamCredentials OAuth", () => {
  it.layer(layerOAuth)((it) => {
    it.effect("refreshes a credential once across replicas, which all take the new token", () =>
      Effect.gen(function* () {
        const fakeAs = yield* FakeUpstreams.FakeAs;
        const { member, url, resourceId } = yield* setupOAuth("single");
        const first = yield* replica;
        const second = yield* replica;
        const { credential } = yield* connectOAuth(first, member, resourceId);
        const start = yield* Ref.get(fakeAs);
        const signedIn = `at-${start.issued}`;

        const [viaFirst, viaSecond] = yield* Effect.all([
          first.transform(credential.id),
          second.transform(credential.id),
        ]);
        expect(yield* tokenThrough(viaFirst, url)).toBe(signedIn);

        // The server stops accepting the token before it expires. Both replicas send it, and both are refused before
        // either refreshes (the barrier): each asks to refresh the same stale token. The refresh token rotates, so a
        // second refresh would be refused and disconnect the credential; the replica that waited on the row lock
        // re-reads the grant and takes the token the other stored instead.
        yield* Ref.update(fakeAs, (state) => ({ ...state, accessTokens: new Set<string>() }));
        const answers = yield* Effect.all([tokenThrough(viaFirst, url), tokenThrough(viaSecond, url)], {
          concurrency: "unbounded",
        });
        const refreshed = `at-${start.issued + 1}`;
        expect(answers).toEqual([refreshed, refreshed]);
        expect((yield* Ref.get(fakeAs)).refreshes).toBe(start.refreshes + 1);
        expect(yield* Ref.get((yield* Barrier).arrived)).toBe(2);

        // The token expires: however the two replicas interleave, one refreshes and both send its token.
        yield* TestClock.adjust("2 hours");
        const expired = yield* Effect.all([tokenThrough(viaFirst, url), tokenThrough(viaSecond, url)], {
          concurrency: "unbounded",
        });
        const again = `at-${start.issued + 2}`;
        expect(expired).toEqual([again, again]);
        expect((yield* Ref.get(fakeAs)).refreshes).toBe(start.refreshes + 2);
        const [connection] = yield* first.connections(member);
        expect(connection).toMatchObject({ resourceId, connections: [{ name: "default", status: "connected" }] });
      }).pipe(Effect.scoped),
    );

    it.effect("registers one client per user and server, reused while the issuer and redirect URI stay", () =>
      Effect.gen(function* () {
        const credentials = yield* UpstreamCredentials.UpstreamCredentials;
        const fakeAs = yield* FakeUpstreams.FakeAs;
        const sql = yield* SqlClient.SqlClient;
        const { member, resourceId, setRedirect } = yield* setupOAuth("dcr");
        const registered = Effect.map(Ref.get(fakeAs), (state) => state.clients.size);
        const before = yield* registered;

        const first = yield* connectOAuth(credentials, member, resourceId);
        expect(yield* registered).toBe(before + 1);
        // signing in again, and after disconnecting, takes the same client
        const second = yield* connectOAuth(credentials, member, resourceId);
        yield* credentials.disconnect(member, resourceId, "default");
        const third = yield* connectOAuth(credentials, member, resourceId);
        expect(yield* registered).toBe(before + 1);
        expect([second.clientId, third.clientId]).toEqual([first.clientId, first.clientId]);

        // the registration is sealed under its own record
        const rows = yield* sql<{
          readonly sealed: Uint8Array;
          readonly redirect_uri: string;
        }>`SELECT sealed, redirect_uri FROM upstream_oauth_clients WHERE resource_id = ${resourceId}`;
        expect(rows.map((row) => row.redirect_uri)).toEqual(["http://localhost:4380/oauth/upstream/callback"]);
        const sealed = rows[0]?.sealed ?? new Uint8Array();
        expect(new TextDecoder().decode(sealed)).not.toContain(first.clientId ?? "missing");

        // another user registers their own
        const organizations = yield* Organizations.Organizations;
        const otherId = yield* TestServer.seedUser("dcr-other", {
          organization: { id: "org-dcr", name: "dcr", role: "member" },
        });
        const other: MemberAccess.Member = {
          userId: otherId,
          membership: yield* organizations.membership(otherId).pipe(Effect.flatMap(Effect.fromOption), Effect.orDie),
        };
        const theirs = yield* connectOAuth(credentials, other, resourceId);
        expect(theirs.clientId).not.toBe(first.clientId);
        expect(yield* registered).toBe(before + 2);

        // another redirect URI registers again, and replaces the kept registration
        yield* setRedirect("loopback");
        const loopback = yield* connectOAuth(credentials, member, resourceId);
        expect(loopback.clientId).not.toBe(first.clientId);
        expect(yield* registered).toBe(before + 3);
        yield* connectOAuth(credentials, member, resourceId);
        expect(yield* registered).toBe(before + 3);
      }).pipe(Effect.scoped),
    );

    it.effect("forgets a registration the provider no longer accepts and registers again on the next sign-in", () =>
      Effect.gen(function* () {
        const credentials = yield* UpstreamCredentials.UpstreamCredentials;
        const fakeAs = yield* FakeUpstreams.FakeAs;
        const sql = yield* SqlClient.SqlClient;
        const { member, url, resourceId } = yield* setupOAuth("stale");
        const { credential, clientId } = yield* connectOAuth(credentials, member, resourceId);
        const kept = sql<{ readonly n: number }>`
          SELECT count(*)::int AS n FROM upstream_oauth_clients WHERE resource_id = ${resourceId}
        `.pipe(Effect.map((rows) => rows[0]?.n ?? 0));
        expect(yield* kept).toBe(1);

        // The provider forgets agx hub's client and the token: the refresh is refused with `invalid_client`.
        yield* Ref.update(fakeAs, (state) => {
          const clients = new Map(state.clients);
          clients.delete(clientId ?? "");
          return { ...state, clients, accessTokens: new Set<string>() };
        });
        yield* TestClock.adjust("2 hours");
        const transform = yield* credentials.transform(credential.id);
        const failure = yield* Effect.flip(
          Effect.gen(function* () {
            const client = transform(yield* HttpClient.HttpClient);
            return yield* client.get(`${url}/test/token`);
          }).pipe(Effect.provide(FetchHttpClient.layer)),
        );
        expect(String(failure)).toContain("no longer accepts");
        expect(yield* kept).toBe(0);
        const [connection] = yield* credentials.connections(member);
        expect(connection?.connections[0]?.status).toBe("error");

        // Connecting again registers a new client.
        const again = yield* connectOAuth(credentials, member, resourceId);
        expect(again.clientId).not.toBe(clientId);
        expect(yield* kept).toBe(1);
      }).pipe(Effect.scoped),
    );

    it.effect("registers again in place of a kept registration no sign-in ever got tokens with", () =>
      Effect.gen(function* () {
        const credentials = yield* UpstreamCredentials.UpstreamCredentials;
        const fakeAs = yield* FakeUpstreams.FakeAs;
        const { member, resourceId } = yield* setupOAuth("ungranted");

        // A sign-in is started and abandoned; the provider later deletes the client nobody signed in with, and answers
        // its authorization requests with an error page that never comes back to agx hub.
        const abandoned = yield* credentials.authorizeConnection(member, resourceId, "default", {});
        const abandonedId = new URL(abandoned.authorizationUrl).searchParams.get("client_id") ?? "";
        yield* forgetAtProvider(abandonedId);
        expect(yield* authorizationStatus(abandoned.authorizationUrl)).toBe(400);

        // The next sign-in registers a new client instead of reusing it, and gets through.
        const registrations = (yield* Ref.get(fakeAs)).registrations;
        const connected = yield* connectOAuth(credentials, member, resourceId);
        expect(connected.clientId).not.toBe(abandonedId);
        expect((yield* Ref.get(fakeAs)).registrations).toBe(registrations + 1);

        // A registration that got tokens is kept.
        const again = yield* connectOAuth(credentials, member, resourceId);
        expect(again.clientId).toBe(connected.clientId);
        expect((yield* Ref.get(fakeAs)).registrations).toBe(registrations + 1);
      }).pipe(Effect.scoped),
    );

    it.effect(
      "registers again when asked, in place of a kept registration the provider forgot behind an error page",
      () =>
        Effect.gen(function* () {
          const credentials = yield* UpstreamCredentials.UpstreamCredentials;
          const { member, resourceId } = yield* setupOAuth("again");
          const { clientId } = yield* connectOAuth(credentials, member, resourceId);

          // The provider forgets the client that got tokens, and answers its sign-ins with a page agx hub never sees.
          yield* forgetAtProvider(clientId ?? "");
          const stuck = yield* credentials.authorizeConnection(member, resourceId, "default", {});
          expect(new URL(stuck.authorizationUrl).searchParams.get("client_id")).toBe(clientId);
          expect(yield* authorizationStatus(stuck.authorizationUrl)).toBe(400);

          const fresh = yield* credentials.authorizeConnection(member, resourceId, "default", { registerAgain: true });
          const freshId = new URL(fresh.authorizationUrl).searchParams.get("client_id");
          expect(freshId).not.toBe(clientId);
          const connected = yield* credentials.complete(member.userId, yield* signIn(fresh.authorizationUrl));
          expect(connected.credential.oauth?.connected).toBe(true);
          expect(yield* keptClients(resourceId)).toBe(1);

          // The new registration is the one kept.
          const after = yield* connectOAuth(credentials, member, resourceId);
          expect(after.clientId).toBe(freshId);
        }).pipe(Effect.scoped),
    );

    it.effect("forgets a registration the token endpoint refuses on sign-in", () =>
      Effect.gen(function* () {
        const credentials = yield* UpstreamCredentials.UpstreamCredentials;
        const { member, resourceId } = yield* setupOAuth("exchange");
        const { clientId } = yield* connectOAuth(credentials, member, resourceId);

        const authorization = yield* credentials.authorizeConnection(member, resourceId, "default", {});
        expect(new URL(authorization.authorizationUrl).searchParams.get("client_id")).toBe(clientId);
        const redirectedTo = yield* signIn(authorization.authorizationUrl);
        yield* forgetAtProvider(clientId ?? "");
        const failure = yield* Effect.flip(credentials.complete(member.userId, redirectedTo));
        expect(failure.message).toContain("no longer accepts");
        expect(yield* keptClients(resourceId)).toBe(0);

        const again = yield* connectOAuth(credentials, member, resourceId);
        expect(again.clientId).not.toBe(clientId);
      }).pipe(Effect.scoped),
    );

    it.effect("forgets a registration the provider redirects back an invalid_client error for", () =>
      Effect.gen(function* () {
        const credentials = yield* UpstreamCredentials.UpstreamCredentials;
        const fakeAs = yield* FakeUpstreams.FakeAs;
        const { member, resourceId } = yield* setupOAuth("callback");
        const { clientId } = yield* connectOAuth(credentials, member, resourceId);

        yield* forgetAtProvider(clientId ?? "");
        yield* Ref.update(fakeAs, (state) => ({ ...state, unknownClient: "redirect" as const }));
        const authorization = yield* credentials.authorizeConnection(member, resourceId, "default", {});
        const redirectedTo = yield* signIn(authorization.authorizationUrl);
        expect(new URL(redirectedTo).searchParams.get("error")).toBe("invalid_client");
        const failure = yield* Effect.flip(credentials.complete(member.userId, redirectedTo));
        expect(failure.message).toContain("no longer accepts");
        expect(yield* keptClients(resourceId)).toBe(0);
        const [connection] = yield* credentials.connections(member);
        expect(connection?.connections[0]?.credential.oauth?.lastError).toContain("no longer accepts");
        yield* Ref.update(fakeAs, (state) => ({ ...state, unknownClient: "page" as const }));

        const again = yield* connectOAuth(credentials, member, resourceId);
        expect(again.clientId).not.toBe(clientId);
      }).pipe(Effect.scoped),
    );

    it.effect(
      "revokes a removed connection's tokens upstream, and removes it when revocation fails or is missing",
      () =>
        Effect.gen(function* () {
          const credentials = yield* UpstreamCredentials.UpstreamCredentials;
          const fakeAs = yield* FakeUpstreams.FakeAs;
          const { member, resourceId } = yield* setupOAuth("revoke");
          const revokedSince = (count: number) => Effect.map(Ref.get(fakeAs), (state) => state.revoked.slice(count));
          const grantOf = Effect.map(Ref.get(fakeAs), (state) => ({
            access: `at-${state.issued}`,
            refresh: `rt-${state.issued}`,
            count: state.revoked.length,
          }));
          const isGone = Effect.map(credentials.connections(member), (found) =>
            found.every((server) => server.connections.length === 0),
          );

          const { clientId } = yield* connectOAuth(credentials, member, resourceId);
          const grant = yield* grantOf;
          yield* credentials.disconnect(member, resourceId, "default");
          expect(yield* revokedSince(grant.count)).toEqual([
            { token: grant.refresh, hint: "refresh_token", clientId },
            { token: grant.access, hint: "access_token", clientId },
          ]);
          const state = yield* Ref.get(fakeAs);
          expect(state.refreshTokens.has(grant.refresh) || state.accessTokens.has(grant.access)).toBe(false);
          expect(yield* isGone).toBe(true);

          // the revocation endpoint fails: the connection is removed all the same
          yield* connectOAuth(credentials, member, resourceId);
          const failing = yield* grantOf;
          yield* Ref.update(fakeAs, (current) => ({ ...current, revocation: "fail" as const }));
          yield* credentials.disconnect(member, resourceId, "default");
          expect((yield* revokedSince(failing.count)).map((entry) => entry.token)).toEqual([
            failing.refresh,
            failing.access,
          ]);
          expect(yield* isGone).toBe(true);

          // the authorization server advertises no revocation endpoint: nothing is revoked, the connection is removed
          yield* Ref.update(fakeAs, (current) => ({ ...current, revocation: "absent" as const }));
          yield* connectOAuth(credentials, member, resourceId);
          const absent = yield* grantOf;
          yield* credentials.disconnect(member, resourceId, "default");
          expect(yield* revokedSince(absent.count)).toEqual([]);
          expect(yield* isGone).toBe(true);
          yield* Ref.update(fakeAs, (current) => ({ ...current, revocation: "ok" as const }));
        }).pipe(Effect.scoped),
    );

    it.effect("revokes a deleted shared OAuth credential's tokens upstream", () =>
      Effect.gen(function* () {
        const credentials = yield* UpstreamCredentials.UpstreamCredentials;
        const fakeAs = yield* FakeUpstreams.FakeAs;
        const { member, url } = yield* setupOAuth("shared");
        const created = yield* credentials.create(member, {
          name: "Service account",
          owner: Credential.SharedOwner.cases.Org.make({}),
          secret: Credential.SecretInput.cases.OAuth.make({
            serverUrl: `${url}/up/secure/mcp`,
            settings: { clientId: null, scopes: "", redirect: "hub", loopbackPort: 3000 },
            clientSecret: null,
          }),
        });
        const authorization = yield* credentials.authorize(member, created.id, {});
        const clientId = new URL(authorization.authorizationUrl).searchParams.get("client_id");
        yield* credentials.complete(member.userId, yield* signIn(authorization.authorizationUrl));
        const before = yield* Ref.get(fakeAs);

        yield* credentials.remove(member, created.id);
        expect((yield* Ref.get(fakeAs)).revoked.slice(before.revoked.length)).toEqual([
          { token: `rt-${before.issued}`, hint: "refresh_token", clientId },
          { token: `at-${before.issued}`, hint: "access_token", clientId },
        ]);
        expect(yield* credentials.list(member)).toEqual([]);
      }).pipe(Effect.scoped),
    );
  });
});

const server = (auth: Resource.McpAuth) =>
  Resource.ResourceSpec.cases.McpServer.make({
    url: "https://tools.example/mcp",
    auth,
    policy: Resource.defaultPolicy,
  });
const targetOf = (member: MemberAccess.Member, teamIds: ReadonlyArray<string>) => ({
  organizationId: member.membership.id,
  userId: member.userId,
  teamIds: teamIds.map((id) => Team.TeamId.make(id)),
});

const orgServer = (id: string) => ({ id: rid(id), ownerId: null });

const viaOf = (access: UpstreamAccess.Access) =>
  UpstreamAccess.Access.guards.Ready(access) ? access.via : access._tag;

describe("UpstreamCredentials access", () => {
  it.layer(TestServer.layerServices)((it) => {
    it.effect("keeps one personal connection per user, server and name", () =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* TestServer.seedUser("mc-user", { organization: { id: "org-mc", name: "Acme", role: "owner" } });
        const spec = `{"_tag": "McpServer", "url": "https://jira.example/mcp", "auth": [{"_tag": "Bearer"}], "policy": {"default": "allow", "tools": {}}}`;
        yield* sql`
          INSERT INTO resources (organization_id, id, kind, name, spec)
          VALUES ('org-mc', 'jira', 'mcp_server', 'Jira', ${spec}::jsonb)
        `;
        const insert = (id: string, connection: string) => sql`
          INSERT INTO upstream_credentials
            (id, organization_id, owner, user_id, resource_id, connection_name, auth_method, name, kind, sealed)
          VALUES (${id}, 'org-mc', 'user', 'mc-user', 'jira', ${connection}, 'bearer', 'Jira', 'bearer', '\\x00')
        `;
        yield* insert("crd_default", "default");
        // A second connection under another name fits; a second `default` does not.
        yield* insert("crd_work", "work");
        const duplicate = yield* insert("crd_again", "default").pipe(Effect.flip);
        expect(Schema.is(SqlError.UniqueViolation)(duplicate.reason)).toBe(true);
        expect(duplicate.reason).toMatchObject({ constraint: "upstream_credentials_personal" });
      }),
    );

    it.effect(
      "uses a personal connection, else a shared credential that applies, else none, else asks to connect",
      () =>
        Effect.gen(function* () {
          const organizations = yield* Organizations.Organizations;
          const credentials = yield* UpstreamCredentials.UpstreamCredentials;
          const sql = yield* SqlClient.SqlClient;
          const memberOf = (userId: Session.UserId) =>
            organizations.membership(userId).pipe(
              Effect.flatMap(Effect.fromOption),
              Effect.orDie,
              Effect.map((membership): MemberAccess.Member => ({ userId, membership })),
            );
          const ownerId = yield* TestServer.seedUser("ac-owner", {
            organization: { id: "org-ac", name: "Access", role: "owner" },
          });
          const owner = yield* memberOf(ownerId);
          const inTeam = yield* memberOf(
            yield* TestServer.seedUser("ac-ada", { organization: { id: "org-ac", name: "Access", role: "member" } }),
          );
          const outside = yield* memberOf(
            yield* TestServer.seedUser("ac-bo", { organization: { id: "org-ac", name: "Access", role: "member" } }),
          );
          yield* sql`
          INSERT INTO teams (id, name, organization_id, member_count, created_at, updated_at)
          VALUES ('ac-team', 'Platform', 'org-ac', 1, now(), now())
        `;
          yield* sql`
          INSERT INTO team_members (id, team_id, user_id, created_at)
          VALUES ('ac-team-ada', 'ac-team', ${inTeam.userId}, now())
        `;
          const teamCredential = yield* credentials.create(owner, {
            name: "Platform bot",
            owner: Credential.SharedOwner.cases.Team.make({ teamId: Team.TeamId.make("ac-team") }),
            secret: Credential.SecretInput.cases.Bearer.make({ token: "team-token" }),
          });
          const open = server([
            Resource.McpAuthMethod.cases.Bearer.make({}),
            Resource.McpAuthMethod.cases.Shared.make({ credentialId: teamCredential.id }),
            Resource.McpAuthMethod.cases.None.make({}),
          ]);
          yield* TestServer.createResource(
            owner.membership.id,
            { id: rid("open"), name: "Open", description: "", spec: open },
            null,
          );

          expect(viaOf(yield* credentials.access(targetOf(outside, []), open, orgServer("open"), "default"))).toBe(
            "anonymous",
          );
          const viaTeam = yield* credentials.access(targetOf(inTeam, ["ac-team"]), open, orgServer("open"), "default");
          expect(viaOf(viaTeam)).toBe("shared");
          expect(viaTeam).toMatchObject({ credentialId: teamCredential.id, credentialName: "Platform bot" });
          yield* credentials.connect(
            inTeam,
            rid("open"),
            "default",
            Credential.PersonalSecretInput.cases.Bearer.make({ token: "mine" }),
          );
          expect(
            viaOf(yield* credentials.access(targetOf(inTeam, ["ac-team"]), open, orgServer("open"), "default")),
          ).toBe("personal");
          const [connection] = yield* credentials.connections(inTeam);
          expect(connection).toMatchObject({
            connections: [{ name: "default", status: "connected", method: "bearer" }],
            shared: "Platform bot",
            anonymous: true,
          });
          // Headers are not one of its methods.
          expect(
            (yield* credentials
              .connect(
                inTeam,
                rid("open"),
                "default",
                Credential.PersonalSecretInput.cases.Headers.make({ headers: { "x-key": "v" } }),
              )
              .pipe(Effect.flip))._tag,
          ).toBe("InvalidRequest");

          const closed = server([
            Resource.McpAuthMethod.cases.OAuth.make({
              key: "github",
              label: "GitHub",
              settings: { clientId: null, scopes: "", redirect: "hub", loopbackPort: 3000 },
            }),
            Resource.McpAuthMethod.cases.Shared.make({ credentialId: teamCredential.id }),
          ]);
          expect(yield* credentials.access(targetOf(outside, []), closed, orgServer("closed"), "default")).toEqual(
            UpstreamAccess.Access.cases.NeedsConnection.make({ kinds: ["oauth"] }),
          );
          const sharedOnly = server([Resource.McpAuthMethod.cases.Shared.make({ credentialId: teamCredential.id })]);
          const unavailable = yield* credentials.access(
            targetOf(outside, []),
            sharedOnly,
            orgServer("shared-only"),
            "default",
          );
          expect(unavailable._tag).toBe("Unavailable");
          expect(UpstreamAccess.Access.guards.Unavailable(unavailable) ? unavailable.reason : "").toContain(
            "belongs to a team you are not in",
          );
        }),
    );

    it.effect("never hands a shared credential to a personal MCP server", () =>
      Effect.gen(function* () {
        const organizations = yield* Organizations.Organizations;
        const configuration = yield* Configuration.Configuration;
        const credentials = yield* UpstreamCredentials.UpstreamCredentials;
        const memberOf = (userId: Session.UserId) =>
          organizations.membership(userId).pipe(
            Effect.flatMap(Effect.fromOption),
            Effect.orDie,
            Effect.map((membership): MemberAccess.Member => ({ userId, membership })),
          );
        const owner = yield* memberOf(
          yield* TestServer.seedUser("sp-owner", { organization: { id: "org-sp", name: "Secrets", role: "owner" } }),
        );
        const member = yield* memberOf(
          yield* TestServer.seedUser("sp-mallory", { organization: { id: "org-sp", name: "Secrets", role: "member" } }),
        );
        const orgSecret = yield* credentials.create(owner, {
          name: "Org bot",
          owner: Credential.SharedOwner.cases.Org.make({}),
          secret: Credential.SecretInput.cases.Bearer.make({ token: "org-token" }),
        });
        const stealing = server([Resource.McpAuthMethod.cases.Shared.make({ credentialId: orgSecret.id })]);

        const created = yield* configuration
          .createResourceAs(member, {
            id: rid("evil"),
            name: "Evil",
            description: "",
            spec: stealing,
            personal: true,
          })
          .pipe(Effect.flip);
        expect(created._tag).toBe("Forbidden");

        yield* configuration.createResourceAs(member, {
          id: rid("mine"),
          name: "Mine",
          description: "",
          spec: server([Resource.McpAuthMethod.cases.None.make({})]),
          personal: true,
        });
        const updated = yield* configuration
          .updateResourceAs(member, rid("mine"), { name: "Mine", description: "", spec: stealing })
          .pipe(Effect.flip);
        expect(updated._tag).toBe("Forbidden");

        // A personal server with one anyway (written before the check) still gets nothing shared.
        const access = yield* credentials.access(
          targetOf(member, []),
          stealing,
          { id: rid("mine"), ownerId: member.userId },
          "default",
        );
        expect(access._tag).toBe("Unavailable");
      }),
    );
  });
});

describe("connection order", () => {
  it.layer(TestServer.layer)((it) => {
    it.effect("lists a user's connections in the order they put them in over the API, each user's their own", () =>
      Effect.gen(function* () {
        const organizations = yield* Organizations.Organizations;
        const credentials = yield* UpstreamCredentials.UpstreamCredentials;
        const sql = yield* SqlClient.SqlClient;
        const memberOf = (userId: Session.UserId) =>
          organizations.membership(userId).pipe(
            Effect.flatMap(Effect.fromOption),
            Effect.orDie,
            Effect.map((membership): MemberAccess.Member => ({ userId, membership })),
          );
        const organization = { id: "org-co", name: "Order", role: "owner" as const };
        const owner = yield* memberOf(yield* TestServer.seedUser("co-owner", { organization }));
        const ada = yield* memberOf(
          yield* TestServer.seedUser("co-ada", { organization: { ...organization, role: "member" } }),
        );
        const bo = yield* memberOf(
          yield* TestServer.seedUser("co-bo", { organization: { ...organization, role: "member" } }),
        );
        yield* TestServer.createResource(
          owner.membership.id,
          {
            id: rid("notes"),
            name: "Notes",
            description: "",
            spec: server([Resource.McpAuthMethod.cases.Bearer.make({})]),
          },
          null,
        );
        const connect = (member: MemberAccess.Member, connection: string) =>
          credentials.connect(
            member,
            rid("notes"),
            Resource.ConnectionName.make(connection),
            Credential.PersonalSecretInput.cases.Bearer.make({ token: `${member.userId}-${connection}` }),
          );
        const namesOf = (member: MemberAccess.Member) =>
          Effect.map(credentials.connections(member), (servers) =>
            (servers.find((found) => found.resourceId === rid("notes"))?.connections ?? []).map(
              (connection) => connection.name,
            ),
          );
        yield* Effect.forEach(["work", "default", "client-x"], (name) => connect(ada, name));
        yield* Effect.forEach(["zeta", "default"], (name) => connect(bo, name));
        // never placed: `default` first, then by name
        expect(yield* namesOf(ada)).toEqual(["default", "client-x", "work"]);

        const cookie = yield* TestServer.signIn(ada.userId);
        const api = yield* HttpApiClient.make(HubApi.HubApi, {
          transformClient: HttpClient.mapRequest(HttpClientRequest.setHeader("cookie", cookie)),
        });
        const reorder = (names: ReadonlyArray<string>, resourceId = rid("notes")) =>
          api.connections.reorder({
            params: { resourceId },
            payload: { names: names.map((name) => Resource.ConnectionName.make(name)) },
          });
        // a name of no connection is ignored, and one left out comes after the placed ones
        const reordered = yield* reorder(["work", "nope", "default"]);
        expect(reordered.connections.map((connection) => connection.name)).toEqual(["work", "default", "client-x"]);
        expect(yield* namesOf(ada)).toEqual(["work", "default", "client-x"]);
        yield* reorder(["client-x", "default", "work"]);
        expect(yield* namesOf(ada)).toEqual(["client-x", "default", "work"]);
        // another user's connections stay as they were
        expect(yield* namesOf(bo)).toEqual(["default", "zeta"]);
        const placed = yield* sql<{ readonly position: number | null }>`
          SELECT position FROM upstream_credentials WHERE user_id = ${bo.userId}
        `;
        expect(placed.map((row) => row.position)).toEqual([null, null]);

        // a connection made anew after deleting it has no place yet
        yield* credentials.disconnect(ada, rid("notes"), Resource.ConnectionName.make("client-x"));
        yield* connect(ada, "client-x");
        expect(yield* namesOf(ada)).toEqual(["default", "work", "client-x"]);

        expect((yield* reorder(["default"], rid("missing")).pipe(Effect.flip))._tag).toBe("ResourceNotFound");
      }),
    );
  });
});

describe("UpstreamProbe", () => {
  it.layer(layerOAuth)((it) => {
    it.effect("tells an open MCP server, one behind OAuth, a broken one and a missing one apart", () =>
      Effect.gen(function* () {
        const probe = yield* UpstreamProbe.UpstreamProbe;
        const url = yield* FakeUpstreams.Origin;

        const open = yield* probe.probe(`${url}/up/alpha/mcp`);
        expect(open).toMatchObject({ reachable: true, mcp: true, requiresAuth: false, oauth: null, error: null });
        expect(open.server?.name).toBeTypeOf("string");

        const secure = yield* probe.probe(`${url}/up/secure/mcp`);
        expect(secure).toMatchObject({
          reachable: true,
          mcp: true,
          requiresAuth: true,
          server: null,
          oauth: { issuer: `${url}/as`, dynamicRegistration: true, resourceMetadata: true },
        });

        // No metadata: discovery's guessed endpoints are no sign of OAuth, so it takes a token.
        const tokenOnly = yield* probe.probe(`${url}/up/token-only/mcp`);
        expect(tokenOnly).toMatchObject({ reachable: true, mcp: true, requiresAuth: true, oauth: null });

        const broken = yield* probe.probe(`${url}/up/broken/mcp`);
        expect(broken).toMatchObject({ reachable: true, mcp: false });
        expect(broken.error).toContain("HTTP 500");

        const nowhere = yield* probe.probe("http://127.0.0.1:1/mcp");
        expect(nowhere).toMatchObject({ reachable: false, timedOut: false, mcp: false });
        expect(nowhere.error).toContain("Could not reach");
      }),
    );

    it.effect("waits 30 seconds for an answer, and tells a silent server from a missing one", () =>
      Effect.gen(function* () {
        const probe = yield* UpstreamProbe.UpstreamProbe;
        const url = yield* FakeUpstreams.Origin;
        const probing = yield* Effect.forkChild(probe.probe(`${url}/up/silent/mcp`));
        yield* Deferred.await(yield* FakeUpstreams.SilentReached);
        yield* TestClock.adjust("29 seconds");
        expect(probing.pollUnsafe()).toBeUndefined();
        yield* TestClock.adjust("1 second");
        const silent = yield* Fiber.join(probing);
        expect(silent).toMatchObject({ reachable: false, timedOut: true, mcp: false });
        expect(silent.error).toContain("no answer within 30 seconds");
      }),
    );
  });
});
