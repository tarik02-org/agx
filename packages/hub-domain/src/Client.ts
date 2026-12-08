import * as Schema from "effect/Schema";
import * as ContextTag from "./ContextTag.ts";
import * as Resource from "./Resource.ts";
import * as Session from "./Session.ts";

export const ClientId = Schema.String.pipe(Schema.brand("ClientId"));
export type ClientId = typeof ClientId.Type;

/**
 * A client's stable identifier, unique among its user's clients and made from its name when it is created: the
 * context tag `client:<slug>` names it, so renaming the client leaves every rule matching it as it was.
 */
export const ClientSlug = Resource.Slug.pipe(Schema.brand("ClientSlug"));
export type ClientSlug = typeof ClientSlug.Type;

/** A client name as typed: trimmed, 1 to 100 characters, with something a slug can be made of. */
export const ClientName = Schema.Trimmed.check(
  Schema.isMinLength(1),
  Schema.isMaxLength(100),
  Schema.makeFilter((name: string) => Resource.slugify(name).length > 0 || "Use at least one letter or digit"),
);

/**
 * How a client's harnesses get upstream tools: `native` lists each one under its namespaced name; `search` lists only
 * `hub_search_tools` and `hub_call_tool`, which find and call them, for harnesses that cannot load tools on demand.
 */
export const ToolLoading = Schema.Literals(["native", "search"]);
export type ToolLoading = typeof ToolLoading.Type;

export const ApiTokenId = Schema.String.pipe(Schema.brand("ApiTokenId"));
export type ApiTokenId = typeof ApiTokenId.Type;

/** A long-lived client credential. Its secret is shown once, when it is created. */
export const ApiToken = Schema.Struct({
  id: ApiTokenId,
  name: Schema.String,
  /** The first characters of the secret, to recognise it by. */
  prefix: Schema.String,
  createdAt: Schema.DateTimeUtcFromString,
  lastUsedAt: Schema.NullOr(Schema.DateTimeUtcFromString),
});
export interface ApiToken extends Schema.Schema.Type<typeof ApiToken> {}

/** A client credential an MCP OAuth client got when the user signed it in for the client, on the consent page. */
export const OAuthGrant = Schema.Struct({
  oauthClientId: Schema.String,
  /** The name the OAuth client registered with, else its ID. */
  oauthClientName: Schema.String,
});
export interface OAuthGrant extends Schema.Schema.Type<typeof OAuthGrant> {}

/**
 * Where a user runs harnesses: a machine, a CI job, an agent host. Every client credential (an API token or an OAuth
 * grant) belongs to one, and acts in the organization the client was created in. The client decides what its
 * harnesses get: its context tags (`client:<slug>` and `tags`, which rules match), how they load upstream tools and
 * whether they may manage agx hub.
 */
export const Client = Schema.Struct({
  id: ClientId,
  slug: ClientSlug,
  name: Schema.String,
  /** Context tags every session through it carries, besides `client:<slug>`: `work`, `ci`. */
  tags: Schema.Array(ContextTag.ContextTag),
  toolLoading: ToolLoading,
  /** Its harnesses get agx hub's management tools, which change configuration as the user. */
  manage: Schema.Boolean,
  apiTokens: Schema.Array(ApiToken),
  oauthGrants: Schema.Array(OAuthGrant),
  createdAt: Schema.DateTimeUtcFromString,
});
export interface Client extends Schema.Schema.Type<typeof Client> {}

/** A client as a session or an audit entry names it. */
export const ClientRef = Schema.Struct({ id: ClientId, slug: ClientSlug, name: Schema.String });
export interface ClientRef extends Schema.Schema.Type<typeof ClientRef> {}

/** Which client a new credential belongs to: one the user has, or a new one by name. */
export const ClientChoice = Schema.TaggedUnion({
  Existing: { clientId: ClientId },
  New: { name: ClientName },
});
export type ClientChoice = typeof ClientChoice.Type;

/** Whose clients to list: the signed-in user's, or for owners and admins another member's. */
export const ClientsQuery = Schema.Struct({ userId: Schema.optional(Session.UserId) });
export interface ClientsQuery extends Schema.Schema.Type<typeof ClientsQuery> {}

export const CreateClient = Schema.Struct({
  name: ClientName,
  /** Absent means none. */
  tags: Schema.optionalKey(ContextTag.ContextTags),
  /** Absent means `native`. */
  toolLoading: Schema.optionalKey(ToolLoading),
  /** Absent means `false`. */
  manage: Schema.optionalKey(Schema.Boolean),
});
export interface CreateClient extends Schema.Schema.Type<typeof CreateClient> {}

/** A client as changed: what is given is replaced. Its slug stays. */
export const UpdateClient = Schema.Struct({
  name: Schema.optionalKey(ClientName),
  tags: Schema.optionalKey(ContextTag.ContextTags),
  toolLoading: Schema.optionalKey(ToolLoading),
  manage: Schema.optionalKey(Schema.Boolean),
});
export interface UpdateClient extends Schema.Schema.Type<typeof UpdateClient> {}

export const CreateApiToken = Schema.Struct({
  name: Schema.Trimmed.check(Schema.isMinLength(1), Schema.isMaxLength(100)),
});
export interface CreateApiToken extends Schema.Schema.Type<typeof CreateApiToken> {}

/** A token just created, with its secret: the only time the secret leaves the server. */
export const CreatedApiToken = Schema.Struct({
  token: ApiToken,
  secret: Schema.String,
});
export interface CreatedApiToken extends Schema.Schema.Type<typeof CreatedApiToken> {}

export class ClientNotFound extends Schema.TaggedError<ClientNotFound>()(
  "ClientNotFound",
  { clientId: Schema.String },
  { httpApiStatus: 404 },
) {}

/** Another client of the user has the name, or a name made into the same slug. */
export class ClientNameTaken extends Schema.TaggedError<ClientNameTaken>()(
  "ClientNameTaken",
  { clientName: Schema.String },
  { httpApiStatus: 409 },
) {}

export class ApiTokenNotFound extends Schema.TaggedError<ApiTokenNotFound>()(
  "ApiTokenNotFound",
  { tokenId: Schema.String },
  { httpApiStatus: 404 },
) {}

export class OAuthGrantNotFound extends Schema.TaggedError<OAuthGrantNotFound>()(
  "OAuthGrantNotFound",
  { oauthClientId: Schema.String, clientId: Schema.String },
  { httpApiStatus: 404 },
) {}
