import * as Context from "effect/Context";
import type * as IpNetwork from "effect/net/IpNetwork";
import type * as Option from "effect/Option";
import type * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";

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
