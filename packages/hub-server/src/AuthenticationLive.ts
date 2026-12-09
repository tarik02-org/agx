import * as Session from "@agx-hub/domain/Session";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as Auth from "./Auth.ts";
import * as Unexpected from "./Unexpected.ts";

/** The `Authentication` middleware of the API: the Better Auth session cookie, or 401. */
export const AuthenticationLive = Layer.effect(
  Session.Authentication,
  Effect.gen(function* () {
    const auth = yield* Auth.Auth;
    return (httpEffect) =>
      Effect.gen(function* () {
        const request = yield* HttpServerRequest.HttpServerRequest;
        const session = yield* auth.getSession(request.headers).pipe(Unexpected.orDie);
        if (Option.isNone(session)) {
          return yield* new Session.Unauthorized({ message: "Sign in to continue" });
        }
        return yield* Effect.provideService(httpEffect, Session.CurrentSession, session.value);
      });
  }),
);
