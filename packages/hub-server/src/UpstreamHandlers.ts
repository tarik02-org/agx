import * as Credential from "@agx-hub/domain/Credential";
import * as HubApi from "@agx-hub/domain/HubApi";
import * as Organization from "@agx-hub/domain/Organization";
import * as Resource from "@agx-hub/domain/Resource";
import * as Session from "@agx-hub/domain/Session";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpApiBuilder from "effect/http-api/HttpApiBuilder";
import * as Auth from "./Auth.ts";
import * as AccessGrants from "./AccessGrants.ts";
import * as Approvals from "./Approvals.ts";
import * as AuditLog from "./AuditLog.ts";
import * as AuthConfig from "./AuthConfig.ts";
import * as Organizations from "./Organizations.ts";
import * as SecretRequests from "./SecretRequests.ts";
import * as SignInPage from "./SignInPage.ts";
import * as UpstreamCredentials from "./UpstreamCredentials.ts";
import * as UpstreamProbe from "./UpstreamProbe.ts";
import * as UpstreamTools from "./UpstreamTools.ts";
import * as Unexpected from "./Unexpected.ts";
import * as UpstreamSignIn from "./UpstreamSignIn.ts";
import * as MemberAccess from "./MemberAccess.ts";

/** `current`: the signed-in user as a member of their organization, or `NoOrganization`. */
const member = Effect.gen(function* () {
  const organizations = yield* Organizations.Organizations;
  const current = Effect.gen(function* () {
    const { user } = yield* Session.CurrentSession;
    const found = yield* organizations.membership(user.id);
    if (Option.isNone(found)) {
      return yield* new Organization.NoOrganization({ message: "You belong to no organization yet" });
    }
    const resolved: MemberAccess.Member = { userId: user.id, membership: found.value };
    return resolved;
  });
  return { current };
});

const credentials = HttpApiBuilder.group(HubApi.HubApi, "credentials", (handlers) =>
  Effect.gen(function* () {
    const { current } = yield* member;
    const store = yield* UpstreamCredentials.UpstreamCredentials;
    return handlers
      .handle("list", () => Effect.flatMap(current, store.list).pipe(Unexpected.orDie))
      .handle("create", ({ payload }) =>
        Effect.flatMap(current, (found) => store.create(found, payload)).pipe(Unexpected.orDie),
      )
      .handle("update", ({ params, payload }) =>
        Effect.flatMap(current, (found) => store.update(found, params.credentialId, payload)).pipe(Unexpected.orDie),
      )
      .handle("delete", ({ params }) =>
        Effect.flatMap(current, (found) => store.remove(found, params.credentialId)).pipe(Unexpected.orDie),
      )
      .handle("authorize", ({ params, payload }) =>
        Effect.flatMap(current, (found) => store.authorize(found, params.credentialId, payload)).pipe(Unexpected.orDie),
      );
  }),
);

const connections = HttpApiBuilder.group(HubApi.HubApi, "connections", (handlers) =>
  Effect.gen(function* () {
    const { current } = yield* member;
    const store = yield* UpstreamCredentials.UpstreamCredentials;
    return handlers
      .handle("list", () => Effect.flatMap(current, store.connections).pipe(Unexpected.orDie))
      .handle("connect", ({ params, payload }) =>
        Effect.flatMap(current, (found) => store.connect(found, params.resourceId, params.connection, payload)).pipe(
          Unexpected.orDie,
        ),
      )
      .handle("rename", ({ params, payload }) =>
        Effect.flatMap(current, (found) =>
          store.renameConnection(found, params.resourceId, params.connection, payload.name),
        ).pipe(Unexpected.orDie),
      )
      .handle("reorder", ({ params, payload }) =>
        Effect.flatMap(current, (found) => store.reorderConnections(found, params.resourceId, payload.names)).pipe(
          Unexpected.orDie,
        ),
      )
      .handle("disconnect", ({ params }) =>
        Effect.flatMap(current, (found) => store.disconnect(found, params.resourceId, params.connection)).pipe(
          Unexpected.orDie,
        ),
      )
      .handle("authorize", ({ params, payload }) =>
        Effect.flatMap(current, (found) =>
          store.authorizeConnection(found, params.resourceId, params.connection, payload),
        ).pipe(Unexpected.orDie),
      );
  }),
);

const upstreamSignIns = HttpApiBuilder.group(HubApi.HubApi, "upstreamSignIns", (handlers) =>
  Effect.gen(function* () {
    const { current } = yield* member;
    const store = yield* UpstreamCredentials.UpstreamCredentials;
    return handlers.handle("complete", ({ payload }) =>
      Effect.flatMap(current, (found) => store.complete(found.userId, payload.url)).pipe(
        Effect.map((completed) => completed.credential),
        Unexpected.orDie,
      ),
    );
  }),
);

const servers = HttpApiBuilder.group(HubApi.HubApi, "servers", (handlers) =>
  Effect.gen(function* () {
    const { current } = yield* member;
    const store = yield* UpstreamCredentials.UpstreamCredentials;
    const tools = yield* UpstreamTools.UpstreamTools;
    const probe = yield* UpstreamProbe.UpstreamProbe;
    const manager = Effect.filterOrFail(
      current,
      (found) => MemberAccess.isManager(found.membership),
      () => new Session.Forbidden({ message: "Only owners and admins change servers' OAuth clients" }),
    );
    return handlers
      .handle("probe", ({ payload }) => Effect.flatMap(current, () => probe.probe(payload.url)).pipe(Unexpected.orDie))
      .handle("tools", ({ params, query }) =>
        Effect.flatMap(current, (found) =>
          tools.preview(found, params.resourceId, query.connection ?? Resource.defaultConnection),
        ).pipe(Unexpected.orDie),
      )
      .handle("setClientSecret", ({ params, payload }) =>
        Effect.flatMap(manager, (found) =>
          store.setClientSecret(found.membership.id, params.resourceId, payload.method, payload.clientSecret),
        ).pipe(Unexpected.orDie),
      );
  }),
);

// A grant writes the user's own rule for a resource they were served; any refusal means it changed meanwhile.
const ruleRefused = (error: { readonly message: string }) =>
  Effect.fail(new Session.InvalidRequest({ message: `Could not turn it on: ${error.message}` }));

const approvals = HttpApiBuilder.group(HubApi.HubApi, "approvals", (handlers) =>
  Effect.gen(function* () {
    const { current } = yield* member;
    const approvals = yield* Approvals.Approvals;
    const grants = yield* AccessGrants.AccessGrants;
    return handlers
      .handle("list", () => Effect.flatMap(current, approvals.list).pipe(Unexpected.orDie))
      .handle("decide", ({ params, payload }) =>
        Effect.flatMap(current, (found) => grants.decide(found, params.approvalId, payload)).pipe(
          Effect.catchTags({
            Forbidden: ruleRefused,
            MemberNotFound: ruleRefused,
            ResourceNotFound: ruleRefused,
            BundleNotFound: ruleRefused,
            NamedContextNotFound: ruleRefused,
            TeamNotFound: ruleRefused,
          }),
          Unexpected.orDie,
        ),
      );
  }),
);

const audit = HttpApiBuilder.group(HubApi.HubApi, "audit", (handlers) =>
  Effect.gen(function* () {
    const { current } = yield* member;
    const auditLog = yield* AuditLog.AuditLog;
    return handlers
      .handle("list", ({ query: { limit, ...filter } }) =>
        Effect.flatMap(current, (found) => auditLog.list(found, limit ?? 100, filter)).pipe(Unexpected.orDie),
      )
      .handle("facets", () => Effect.flatMap(current, auditLog.facets).pipe(Unexpected.orDie));
  }),
);

const secretRequests = HttpApiBuilder.group(HubApi.HubApi, "secretRequests", (handlers) =>
  Effect.gen(function* () {
    const { current } = yield* member;
    const requests = yield* SecretRequests.SecretRequests;
    return handlers
      .handle("get", ({ params }) =>
        Effect.flatMap(current, (found) => requests.get(found, params.requestId)).pipe(Unexpected.orDie),
      )
      .handle("submit", ({ params, payload }) =>
        Effect.flatMap(current, (found) => requests.submit(found, params.requestId, payload)).pipe(Unexpected.orDie),
      );
  }),
);

/**
 * Shared credentials, personal connections, upstream sign-ins and the links to paste secrets, what servers say about
 * themselves, approvals and the audit log.
 */
export const layer = Layer.mergeAll(
  credentials,
  connections,
  upstreamSignIns,
  servers,
  secretRequests,
  approvals,
  audit,
);

/**
 * `GET /oauth/upstream/callback`: where OAuth providers send the browser back after signing in to an upstream server
 * (`hub` redirects). The browser must carry the session of the user who started the sign-in. It answers the sign-in
 * page (`SignInPage`) in the window the sign-in ran in, linking back to the page it started from
 * (`StartAuthorization.returnTo`), or Connections.
 */
export const callback = HttpRouter.use((router) =>
  Effect.gen(function* () {
    const auth = yield* Auth.Auth;
    const store = yield* UpstreamCredentials.UpstreamCredentials;
    const config = yield* AuthConfig.AuthConfig;
    const origin = config.publicUrl.origin;
    // `returnTo` is a path (`StartAuthorization`); the origin stays agx hub's whatever it holds.
    const back = (returnTo: string | null) => {
      const page = new URL(returnTo ?? "/connections", origin);
      return `${origin}${page.pathname}${page.search}`;
    };

    yield* router.add(
      "GET",
      UpstreamSignIn.callbackPath,
      Effect.gen(function* () {
        const request = yield* HttpServerRequest.HttpServerRequest;
        // The path and query are what matter; the origin is agx hub's own, as the provider was told.
        const redirectedTo = new URL(request.url, origin);
        const state = redirectedTo.searchParams.get("state");
        const failed = (message: string) =>
          SignInPage.render(Credential.SignInEnded.cases.SignInFailed.make({ state, message }), back(null));
        const session = yield* auth.getSession(request.headers);
        if (Option.isNone(session)) {
          return yield* failed("Sign in to agx hub in this browser, then start the connection again");
        }
        return yield* store.complete(session.value.user.id, redirectedTo.href).pipe(
          Effect.flatMap(({ credential, returnTo }) =>
            SignInPage.render(
              Credential.SignInEnded.cases.SignedIn.make({
                state,
                credentialId: credential.id,
                name: credential.name,
              }),
              back(returnTo),
            ),
          ),
          Effect.catchTag("OAuthFailed", (error) => failed(error.message)),
        );
      }).pipe(Unexpected.orDie),
    );
  }),
);
