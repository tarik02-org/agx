import * as HubApi from "@agx-hub/domain/HubApi";
import * as Session from "@agx-hub/domain/Session";
import * as Effect from "effect/Effect";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpApiBuilder from "effect/http-api/HttpApiBuilder";
import * as Auth from "./Auth.ts";
import * as AccountHandlers from "./AccountHandlers.ts";
import * as Clients from "./Clients.ts";
import * as Unexpected from "./Unexpected.ts";

/** Whatever Better Auth refused is an invalid request, in its own words. */
const invalid = (error: Auth.AuthRefusal) => Effect.fail(new Session.InvalidRequest({ message: error.description }));

/** The consent page of the authorization server: who is asking, and the user's answer with the client picked. */
export const layer = HttpApiBuilder.group(HubApi.HubApi, "oauth", (handlers) =>
  Effect.gen(function* () {
    const auth = yield* Auth.Auth;
    const clients = yield* Clients.Clients;
    const current = yield* AccountHandlers.actor;
    return handlers
      .handle("client", ({ params }) =>
        Effect.gen(function* () {
          const request = yield* HttpServerRequest.HttpServerRequest;
          return yield* auth.oauthClient(request.headers, params.oauthClientId);
        }).pipe(Effect.catchTag(["AuthUnauthorized", "AuthForbidden", "AuthRejected"], invalid), Unexpected.orDie),
      )
      .handle("consent", ({ payload }) =>
        Effect.gen(function* () {
          const request = yield* HttpServerRequest.HttpServerRequest;
          const session = yield* Session.CurrentSession;
          if (payload.accept && payload.client === undefined) {
            return yield* new Session.InvalidRequest({ message: "Pick the client this harness runs on" });
          }
          // A client created here belongs to the organization the user acts in, and the grant acts in its client's.
          const { organizationId } = yield* current;
          const client =
            payload.accept && payload.client !== undefined
              ? yield* clients.resolve(session.user.id, payload.client, organizationId)
              : undefined;
          return yield* auth
            .consent(request.headers, session.sessionId, {
              oauthQuery: payload.oauthQuery,
              accept: payload.accept,
              clientId: client?.id,
            })
            .pipe(Effect.catchTag(["AuthUnauthorized", "AuthForbidden", "AuthRejected"], invalid));
        }).pipe(Unexpected.orDie),
      );
  }),
);
