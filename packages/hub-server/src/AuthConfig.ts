// @effect-diagnostics unstableApiUsage:off
// `IpNetwork` is marked unstable; it is what Effect's own trusted-proxy middleware (`HttpMiddleware.xForwardedHeaders`)
// matches proxies with.
import * as Config from "effect/Config";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as IpNetwork from "effect/net/IpNetwork";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as Base64Url from "effect/encoding/Base64Url";
import * as RootSecret from "./RootSecret.ts";

/** An OpenID Connect provider users sign in with, found through its discovery document. */
export const OidcProvider = Schema.Struct({
  /** Appears in the callback URL: `<publicUrl>/api/auth/oauth2/callback/<id>`. */
  id: Schema.String.check(Schema.isPattern(/^[a-z0-9-]+$/)),
  name: Schema.String,
  discoveryUrl: Schema.String,
  clientId: Schema.String,
  clientSecret: Schema.optional(Schema.String),
  scopes: Schema.optional(Schema.Array(Schema.String)),
});
export interface OidcProvider extends Schema.Schema.Type<typeof OidcProvider> {}

export class AuthConfig extends Context.Service<
  AuthConfig,
  {
    /** Where browsers and harnesses reach the hub: the origin of the web app, the API and `/mcp`. */
    readonly publicUrl: URL;
    /** Better Auth's secret, derived from `AGX_HUB_SECRET` (`RootSecret`). */
    readonly secret: Redacted.Redacted<string>;
    /** Accepted once, on a database without users, as the first owner. */
    readonly bootstrapEmail: Option.Option<string>;
    /**
     * Lets whoever holds it create the first owner with a password, once, on a database without users (the
     * `/bootstrap` page), for deployments without an OpenID Connect provider.
     */
    readonly bootstrapToken: Option.Option<Redacted.Redacted<string>>;
    /** Whether users may sign up and sign in with an email address and a password. */
    readonly passwordAuth: boolean;
    /**
     * Whether Better Auth limits the requests a client IP makes to its routes (sign-in, sign-up, second factors);
     * off only in tests, which sign in faster than a person.
     */
    readonly rateLimit: boolean;
    /**
     * The reverse proxies in front of the hub. A request from one of them is from the last `X-Forwarded-For` address
     * that is not one of them; any other request is from the address it came from, whatever headers it sends.
     */
    readonly trustedProxies: ReadonlyArray<IpNetwork.IpNetwork>;
    /** The organization the first owner gets. */
    readonly organizationName: string;
    readonly providers: ReadonlyArray<OidcProvider>;
    /** Origins Better Auth accepts requests from besides `publicUrl`, e.g. a web dev server. */
    readonly trustedOrigins: ReadonlyArray<string>;
  }
>()("@agx-hub/server/AuthConfig") {}

export class InvalidAuthSecret extends Schema.TaggedError<InvalidAuthSecret>()("InvalidAuthSecret", {
  message: Schema.String,
}) {}

export class InvalidTrustedProxy extends Schema.TaggedError<InvalidTrustedProxy>()("InvalidTrustedProxy", {
  message: Schema.String,
}) {}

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

export const make = Effect.fn("AuthConfig.make")(function* () {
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

export const layer = Layer.effect(AuthConfig, make());

export const layerTest = (overrides: Partial<AuthConfig["Service"]> = {}) =>
  Layer.succeed(
    AuthConfig,
    AuthConfig.of({
      publicUrl: new URL("http://localhost:4380"),
      secret: Redacted.make("test-secret-test-secret-test-secret-0123"),
      bootstrapEmail: Option.none(),
      bootstrapToken: Option.none(),
      passwordAuth: true,
      rateLimit: false,
      organizationName: "test",
      providers: [],
      trustedOrigins: [],
      trustedProxies: [],
      ...overrides,
    }),
  );
