import * as Config from "effect/Config";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as IpNetwork from "effect/net/IpNetwork";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as Base64Url from "effect/encoding/Base64Url";
import * as RootSecret from "./RootSecret.ts";
import { AuthConfig, InvalidAuthSecret, InvalidTrustedProxy, OidcProvider } from "./AuthConfig.ts";

/** A network (`10.0.0.0/8`) or one address, as the network of just it. */
const parseProxy = (entry: string) => {
  const text = entry.trim();
  const network = text.includes("/") ? text : `${text}/${text.includes(":") ? 128 : 32}`;
  return Result.match(IpNetwork.fromString(network), {
    onFailure: () =>
      Effect.fail(
        new InvalidTrustedProxy({ message: `AGX_HUB_TRUSTED_PROXIES: ${text} is not an IP address or network` }),
      ),
    onSuccess: Effect.succeed,
  });
};

const Providers = Schema.fromJsonString(Schema.Array(OidcProvider));

export const makeAuthConfig = Effect.fn("makeAuthConfig")(function* () {
  const publicUrl = yield* Config.URL("AGX_HUB_PUBLIC_URL").pipe(Config.withDefault(new URL("http://localhost:4380")));
  const secret = Redacted.make(Base64Url.encode(yield* RootSecret.derive(yield* RootSecret.config, "better-auth")));
  const bootstrapEmail = yield* Config.option(Config.String("AGX_HUB_BOOTSTRAP_EMAIL"));
  const bootstrapToken = yield* Config.option(Config.Redacted("AGX_HUB_BOOTSTRAP_TOKEN"));
  if (Option.exists(bootstrapToken, (token) => Redacted.value(token).length < 32)) {
    return yield* new InvalidAuthSecret({ message: "AGX_HUB_BOOTSTRAP_TOKEN must be 32 characters or more" });
  }
  const passwordAuth = yield* Config.Boolean("AGX_HUB_PASSWORD_AUTH").pipe(Config.withDefault(true));
  const organizationName = yield* Config.String("AGX_HUB_ORGANIZATION_NAME").pipe(Config.withDefault("agx hub"));
  const providers = yield* Config.schema(Providers, "AGX_HUB_OIDC_PROVIDERS").pipe(Config.withDefault([]));
  const trustedOrigins = yield* Config.Array(Schema.String, "AGX_HUB_TRUSTED_ORIGINS").pipe(Config.withDefault([]));
  const trustedProxies = yield* Effect.forEach(
    yield* Config.Array(Schema.String, "AGX_HUB_TRUSTED_PROXIES").pipe(Config.withDefault([])),
    parseProxy,
  );
  return AuthConfig.of({
    publicUrl,
    secret,
    bootstrapEmail: Option.map(bootstrapEmail, (email) => email.trim().toLowerCase()),
    bootstrapToken,
    passwordAuth,
    rateLimit: true,
    organizationName,
    providers,
    trustedOrigins,
    trustedProxies,
  });
});

export const AuthConfigLive = Layer.effect(AuthConfig, makeAuthConfig());
