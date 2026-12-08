import { HubApi, Session } from "@agx-hub/domain";
import * as Effect from "effect/Effect";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpApiBuilder from "effect/http-api/HttpApiBuilder";
import * as Auth from "./Auth.ts";
import * as AccountHandlers from "./AccountHandlers.ts";
import * as Machines from "./Machines.ts";
import * as Database from "./Database.ts";

const invalid = (error: Auth.AuthError): Effect.Effect<never, Session.InvalidRequest> =>
  error.status !== undefined && error.status >= 400 && error.status < 500
    ? Effect.fail(new Session.InvalidRequest({ message: error.description }))
    : Effect.die(error);

/** The consent page of the authorization server: who is asking, and the user's answer with the machine picked. */
export const layer = HttpApiBuilder.group(HubApi.HubApi, "oauth", (handlers) =>
  Effect.gen(function* () {
    const auth = yield* Auth.Auth;
    const machines = yield* Machines.Machines;
    const current = yield* AccountHandlers.actor;
    return handlers
      .handle("client", ({ params }) =>
        Effect.gen(function* () {
          const request = yield* HttpServerRequest.HttpServerRequest;
          return yield* auth.oauthClient(request.headers, params.clientId);
        }).pipe(Effect.catchTag("AuthError", invalid), Database.orDie),
      )
      .handle("consent", ({ payload }) =>
        Effect.gen(function* () {
          const request = yield* HttpServerRequest.HttpServerRequest;
          const session = yield* Session.CurrentSession;
          if (payload.accept && payload.machine === undefined) {
            return yield* new Session.InvalidRequest({ message: "Pick the machine this harness runs on" });
          }
          // A machine created here belongs to the organization the user acts in, and the grant acts in its machine's.
          const { organizationId } = yield* current;
          const machine =
            payload.accept && payload.machine !== undefined
              ? yield* machines.resolve(session.user.id, payload.machine, organizationId)
              : undefined;
          return yield* auth
            .consent(request.headers, session.sessionId, {
              oauthQuery: payload.oauthQuery,
              accept: payload.accept,
              machineId: machine?.id,
              scopes: payload.scopes,
            })
            .pipe(Effect.catchTag("AuthError", invalid));
        }).pipe(Database.orDie),
      );
  }),
);
