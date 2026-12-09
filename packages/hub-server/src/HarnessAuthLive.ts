import type * as Session from "@agx-hub/domain/Session";
import * as Digest from "effect/crypto/Digest";
import * as Effect from "effect/Effect";
import * as Base64Url from "effect/encoding/Base64Url";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Headers from "effect/http/Headers";
import { AuthStore } from "./AuthStore.ts";
import * as Clients from "./Clients.ts";
import * as Organizations from "./Organizations.ts";
import { HarnessAuth, HarnessCredential, Unauthenticated } from "./HarnessAuth.ts";

interface Found {
  readonly userId: Session.UserId;
  readonly client: Clients.Settings;
  readonly organizationId: Session.OrganizationId;
  readonly credential: HarnessCredential;
}

const bearer = (headers: Headers.Headers): Option.Option<string> =>
  Headers.get(headers, "authorization").pipe(
    Option.flatMap((value) => {
      const match = /^Bearer\s+(\S+)\s*$/i.exec(value);
      return Option.fromNullishOr(match?.[1]);
    }),
  );

export const makeHarnessAuth = Effect.fn("makeHarnessAuth")(function* () {
  const authStore = yield* AuthStore;
  const clients = yield* Clients.Clients;
  const organizations = yield* Organizations.Organizations;
  const digest = yield* Digest.Digest;

  /**
   * An unexpired, unrevoked access token Better Auth's authorization server issued, whose grant's client (its reference
   * ID, see `Auth`) still exists.
   */
  const oauth = Effect.fn("HarnessAuth.oauth")(function* (token: string) {
    const stored = Base64Url.encode(yield* digest.digest(Digest.sha256, new TextEncoder().encode(token)));
    return Option.map(yield* authStore.findAccessToken(stored), (access): Found => ({
      userId: access.userId,
      client: access.client,
      organizationId: access.organizationId,
      credential: HarnessCredential.cases.OAuth.make({
        oauthClientId: access.oauthClientId,
        oauthClientName: access.oauthClientName,
      }),
    }));
  });

  const apiToken = Effect.fn("HarnessAuth.apiToken")(function* (secret: string) {
    return Option.map(yield* clients.authenticate(secret), (holder): Found => ({
      userId: holder.userId,
      client: holder.client,
      organizationId: holder.organizationId,
      credential: HarnessCredential.cases.ApiToken.make({ tokenId: holder.tokenId }),
    }));
  });

  const authenticate = Effect.fn("HarnessAuth.authenticate")(function* (headers: Headers.Headers) {
    const token = bearer(headers);
    if (Option.isNone(token)) {
      return yield* new Unauthenticated({ invalidToken: false });
    }
    const found = token.value.startsWith(Clients.secretPrefix)
      ? yield* apiToken(token.value)
      : yield* oauth(token.value);
    if (Option.isNone(found)) {
      return yield* new Unauthenticated({ invalidToken: true });
    }
    const user = yield* organizations.user(found.value.userId);
    if (Option.isNone(user)) {
      return yield* new Unauthenticated({ invalidToken: true });
    }
    // The credential acts in its client's organization, while the user is still a member of it.
    const organization = yield* organizations.membershipIn(found.value.userId, found.value.organizationId);
    return {
      user: user.value,
      organization: Option.getOrNull(organization),
      client: found.value.client,
      credential: found.value.credential,
    };
  });

  return HarnessAuth.of({ authenticate });
});

export const HarnessAuthLive: Layer.Layer<
  HarnessAuth,
  never,
  AuthStore | Clients.Clients | Organizations.Organizations
> = Layer.effect(HarnessAuth, makeHarnessAuth()).pipe(Layer.provide(Digest.layerWebCrypto));
