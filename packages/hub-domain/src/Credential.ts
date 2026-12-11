/**
 * Credentials: what agx hub uses to reach upstream MCP servers and private skill repositories. A credential is shared
 * (by the organization or one of its teams, a service account an MCP server resource names) or personal: one user's
 * connection to one server, made with one of its personal auth methods, or their Git credential for skill sources.
 * Secrets are written, never read back: the API answers what a credential is, not what it holds.
 */
import * as Schema from "effect/Schema";
import * as Resource from "./Resource.ts";
import * as Session from "./Session.ts";
import * as Team from "./Team.ts";

export const CredentialId = Schema.String.check(Schema.isPattern(/^crd_[A-Za-z0-9_-]+$/)).pipe(
  Schema.brand("CredentialId"),
);
export type CredentialId = typeof CredentialId.Type;

export const CredentialKind = Schema.Literals(["none", "bearer", "headers", "oauth"]);
export type CredentialKind = typeof CredentialKind.Type;

/** Who a credential belongs to: one user (a personal connection), the organization, or a team of it. */
export const Owner = Schema.TaggedUnion({
  User: { userId: Session.UserId },
  Org: {},
  Team: { teamId: Team.TeamId },
});
export type Owner = typeof Owner.Type;

/** Whether the credential is shared, the organization's or a team's, rather than one user's own. */
export const isShared = (owner: Owner): boolean =>
  Owner.match(owner, { User: () => false, Org: () => true, Team: () => true });

/** The team whose credential it is; a user's and the organization's have none. */
export const teamOf = (owner: Owner): Team.TeamId | undefined =>
  Owner.match(owner, { User: () => undefined, Org: () => undefined, Team: ({ teamId }) => teamId });

/** The owners a shared credential may have. */
export const SharedOwner = Schema.TaggedUnion({
  Org: {},
  Team: { teamId: Team.TeamId },
});
export type SharedOwner = typeof SharedOwner.Type;

/** An HTTP header name (RFC 9110 token), not one agx hub sets itself. */
export const HeaderName = Schema.String.check(
  Schema.isPattern(/^[!#$%&'*+.^_`|~0-9A-Za-z-]{1,100}$/, { message: "Use a valid HTTP header name" }),
);

const SecretValue = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(10_000));

/** What a credential holds, as written. An OAuth credential gets its tokens by signing in (`authorize`) afterwards. */
export const SecretInput = Schema.TaggedUnion({
  None: {},
  Bearer: { token: SecretValue },
  Headers: { headers: Schema.Record(HeaderName, SecretValue) },
  OAuth: {
    /** The MCP server the grant is for; its metadata names the authorization server. */
    serverUrl: Resource.HttpUrl,
    settings: Resource.OAuthSettings,
    /** The secret of a static, confidential client; `null` for public or dynamically registered ones. */
    clientSecret: Schema.NullOr(SecretValue),
  },
});
export type SecretInput = typeof SecretInput.Type;

/** The secrets a user enters for a personal connection by hand; OAuth ones sign in instead. */
export const PersonalSecretInput = Schema.TaggedUnion({
  Bearer: SecretInput.cases.Bearer.fields,
  Headers: SecretInput.cases.Headers.fields,
});
export type PersonalSecretInput = typeof PersonalSecretInput.Type;

/** Whether a secret is one a user may hold as a credential of their own, bound to no server: a token or headers. */
export const isPersonalSecret = (input: SecretInput): input is SecretInput & PersonalSecretInput =>
  SecretInput.match(input, { None: () => false, Bearer: () => true, Headers: () => true, OAuth: () => false });

/** The state of an OAuth credential, without its tokens. */
export const OAuthState = Schema.Struct({
  serverUrl: Schema.String,
  settings: Resource.OAuthSettings,
  /** Holds an access token (which may be refreshed when it expires). */
  connected: Schema.Boolean,
  expiresAt: Schema.NullOr(Schema.DateTimeUtcFromString),
  scope: Schema.NullOr(Schema.String),
  /** What went wrong the last time agx hub used or refreshed the grant, until a sign-in succeeds. */
  lastError: Schema.NullOr(Schema.String),
});
export type OAuthState = typeof OAuthState.Type;

export const Credential = Schema.Struct({
  id: CredentialId,
  name: Schema.String,
  owner: Owner,
  kind: CredentialKind,
  /** A personal connection's server. */
  resourceId: Schema.NullOr(Resource.ResourceId),
  /** A personal connection's name (`Resource.ConnectionName`). */
  connection: Schema.NullOr(Resource.ConnectionName),
  /** The server's method a personal connection was made with (`Resource.methodKey`). */
  method: Schema.NullOr(Schema.String),
  /** The names of the headers a `headers` credential sends; the values stay sealed. */
  headerNames: Schema.Array(Schema.String),
  oauth: Schema.NullOr(OAuthState),
  createdAt: Schema.DateTimeUtcFromString,
  updatedAt: Schema.DateTimeUtcFromString,
});
export type Credential = typeof Credential.Type;

/**
 * Whom a new credential belongs to: the organization or a team (shared), or the signed-in user (`Me`): a personal Git
 * credential, a token or headers that fetches the private repositories of their personal skill sources. Connections
 * to MCP servers are made from the server instead.
 */
export const NewOwner = Schema.TaggedUnion({
  Me: {},
  Org: {},
  Team: { teamId: Team.TeamId },
});
export type NewOwner = typeof NewOwner.Type;

export const CreateCredential = Schema.Struct({
  name: Resource.DisplayName,
  owner: NewOwner,
  secret: SecretInput,
});
export type CreateCredential = typeof CreateCredential.Type;

export const UpdateCredential = Schema.Struct({
  name: Resource.DisplayName,
  /** `null` keeps what the credential holds. A new OAuth configuration drops its tokens. */
  secret: Schema.NullOr(SecretInput),
});
export type UpdateCredential = typeof UpdateCredential.Type;

/** Where one of a user's connections stands. */
export const ConnectionStatus = Schema.Literals(["not_connected", "connected", "error"]);
export type ConnectionStatus = typeof ConnectionStatus.Type;

/** One way a user may connect to a server themselves. */
export const ConnectionMethod = Schema.Struct({
  key: Schema.String,
  kind: Resource.PersonalKind,
  label: Schema.String,
  /** Where an OAuth method's provider sends the browser back; `null` for the others. */
  redirect: Schema.NullOr(Resource.OAuthRedirect),
});
export type ConnectionMethod = typeof ConnectionMethod.Type;

/** One of the user's connections to a server: their personal credential under a name (`Resource.ConnectionName`). */
export const Connection = Schema.Struct({
  name: Resource.ConnectionName,
  status: ConnectionStatus,
  /** The method it was made with. */
  method: Schema.NullOr(Schema.String),
  credential: Credential,
});
export type Connection = typeof Connection.Type;

/**
 * An MCP server the signed-in user may connect to themselves (it allows a personal method), and how agx hub reaches it
 * for them: their connections (`default` first, then by name), else a shared credential that applies (`shared`, its
 * name), else anonymously.
 */
export const ServerConnections = Schema.Struct({
  resourceId: Resource.ResourceId,
  name: Schema.String,
  url: Schema.String,
  methods: Schema.Array(ConnectionMethod),
  connections: Schema.Array(Connection),
  shared: Schema.NullOr(Schema.String),
  anonymous: Schema.Boolean,
});
export type ServerConnections = typeof ServerConnections.Type;

/** A new name for one of the user's connections. */
export const RenameConnection = Schema.Struct({ name: Resource.ConnectionName });
export type RenameConnection = typeof RenameConnection.Type;

/** The user's connections to a server in the order they want them listed; those not named come after. */
export const ReorderConnections = Schema.Struct({ names: Schema.Array(Resource.ConnectionName) });
export type ReorderConnections = typeof ReorderConnections.Type;

/** The user has a connection to the server under that name already. */
export class ConnectionNameTaken extends Schema.TaggedError<ConnectionNameTaken>()(
  "ConnectionNameTaken",
  { resourceId: Schema.String, connection: Schema.String },
  { httpApiStatus: 409 },
) {
  override get message(): string {
    return `You have a connection named ${this.connection} to this server already`;
  }
}

/** The user has no connection to the server under that name. */
export class ConnectionNotFound extends Schema.TaggedError<ConnectionNotFound>()(
  "ConnectionNotFound",
  { resourceId: Schema.String, connection: Schema.String },
  { httpApiStatus: 404 },
) {
  override get message(): string {
    return `You have no connection named ${this.connection} to ${this.resourceId}`;
  }
}

/** An OAuth sign-in agx hub started: where to send the browser, and where the provider sends it back. */
export const Authorization = Schema.Struct({
  authorizationUrl: Schema.String,
  redirect: Resource.OAuthRedirect,
  redirectUri: Schema.String,
});
export type Authorization = typeof Authorization.Type;

/** The URL the provider redirected the browser to, pasted by the user (loopback redirects). */
export const CompleteAuthorization = Schema.Struct({
  url: Schema.Trimmed.check(Schema.isMinLength(1), Schema.isMaxLength(10_000)),
});
export type CompleteAuthorization = typeof CompleteAuthorization.Type;

/**
 * The `BroadcastChannel` agx hub's OAuth callback page announces how a sign-in ended on (`SignInEnded`), so the page
 * that started it in another window, and any other open agx hub page, learns it.
 */
export const signInChannel = "agx-hub:upstream-sign-in";

/**
 * How a sign-in that came back to agx hub's callback ended. `state` is the OAuth `state` it came back with, which the
 * starting page finds in the authorization URL it opened; `null` when the provider sent none.
 */
export const SignInEnded = Schema.TaggedUnion({
  SignedIn: { state: Schema.NullOr(Schema.String), credentialId: CredentialId, name: Schema.String },
  SignInFailed: { state: Schema.NullOr(Schema.String), message: Schema.String },
});
export type SignInEnded = typeof SignInEnded.Type;

/**
 * Which OAuth method to sign in with, the page of agx hub the sign-in window links back to (a path, e.g. `/servers`),
 * and whether to drop the client registration a personal connection keeps and register a new one: for a provider that
 * forgot it and answers with an error page of its own, which agx hub never sees.
 */
export const StartAuthorization = Schema.Struct({
  method: Schema.optionalKey(Schema.String),
  returnTo: Schema.optionalKey(Schema.String.check(Schema.isPattern(/^\/(?!\/)/), Schema.isMaxLength(2000))),
  registerAgain: Schema.optionalKey(Schema.Boolean),
});
export type StartAuthorization = typeof StartAuthorization.Type;

/** A static OAuth client secret for the personal connections of one OAuth method of a server; `null` removes it. */
export const ClientSecret = Schema.Struct({
  method: Resource.MethodKey,
  clientSecret: Schema.NullOr(SecretValue),
});
export type ClientSecret = typeof ClientSecret.Type;

/** One tool of an upstream server as agx hub serves it. */
export const ToolPreview = Schema.Struct({
  name: Schema.String,
  /** The name harnesses see for a native server's tool. */
  namespacedName: Schema.String,
  title: Schema.NullOr(Schema.String),
  description: Schema.String,
  policy: Resource.ToolPolicy,
  annotations: Schema.optionalKey(Resource.ToolAnnotations),
  inputSchema: Schema.Record(Schema.String, Schema.Unknown),
});
export type ToolPreview = typeof ToolPreview.Type;

/** Which of the caller's connections to list a server's tools with; `default` when absent. */
export const ToolsQuery = Schema.Struct({ connection: Schema.optionalKey(Resource.ConnectionName) });
export type ToolsQuery = typeof ToolsQuery.Type;

/** An upstream server's tools fetched with the caller's credential, or why they could not be. */
export const ServerTools = Schema.Struct({
  resourceId: Resource.ResourceId,
  /** The connection the tools were asked for. */
  connection: Resource.ConnectionName,
  /** What the tools were listed with: the caller's connection, a shared credential (`credentialName`), or nothing. */
  via: Schema.NullOr(Schema.Literals(["personal", "shared", "anonymous"])),
  credentialName: Schema.NullOr(Schema.String),
  tools: Schema.Array(ToolPreview),
  error: Schema.NullOr(Schema.String),
});
export type ServerTools = typeof ServerTools.Type;

export class CredentialNotFound extends Schema.TaggedError<CredentialNotFound>()(
  "CredentialNotFound",
  { credentialId: Schema.String },
  { httpApiStatus: 404 },
) {}

/** An OAuth step failed: discovery, registration, the sign-in itself or the token exchange. */
export class OAuthFailed extends Schema.TaggedError<OAuthFailed>()(
  "OAuthFailed",
  { message: Schema.String },
  { httpApiStatus: 400 },
) {}
