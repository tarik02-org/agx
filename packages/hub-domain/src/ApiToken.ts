import * as Schema from "effect/Schema";
import * as ContextTag from "./ContextTag.ts";
import * as Machine from "./Machine.ts";

export const ApiTokenId = Schema.String.pipe(Schema.brand("ApiTokenId"));
export type ApiTokenId = typeof ApiTokenId.Type;

/**
 * What a harness credential may do: `read` serves its selection (tools, skills, prompts, context); `manage` also lists
 * agx hub's management tools, which change configuration as the user, with the user's own permissions.
 */
export const Access = Schema.Literals(["read", "manage"]);
export type Access = typeof Access.Type;

/**
 * How a harness credential gets upstream tools: `native` lists each one under its namespaced name; `search` lists
 * only `search_tools` and `call_tool`, which find and call them, for harnesses that cannot load tools on demand.
 */
export const ToolLoading = Schema.Literals(["native", "search"]);
export type ToolLoading = typeof ToolLoading.Type;

/** A long-lived harness credential, bound to a machine. The secret is never shown again after creation. */
export const ApiToken = Schema.Struct({
  id: ApiTokenId,
  name: Schema.String,
  machine: Machine.Machine,
  access: Access,
  toolLoading: ToolLoading,
  /** Context tags every connection with it carries (`ContextTag`): `harness:codex`, `ci`. */
  tags: Schema.Array(ContextTag.ContextTag),
  /** The first characters of the secret, to recognise it by. */
  prefix: Schema.String,
  createdAt: Schema.DateTimeUtcFromString,
  lastUsedAt: Schema.NullOr(Schema.DateTimeUtcFromString),
});
export interface ApiToken extends Schema.Schema.Type<typeof ApiToken> {}

export const CreateApiToken = Schema.Struct({
  name: Schema.Trimmed.check(Schema.isMinLength(1), Schema.isMaxLength(100)),
  machine: Machine.MachineChoice,
  /** Absent means `read`. */
  access: Schema.optionalKey(Access),
  /** Absent means `native`. */
  toolLoading: Schema.optionalKey(ToolLoading),
  /** Absent means none. */
  tags: Schema.optionalKey(ContextTag.ContextTags),
});
export interface CreateApiToken extends Schema.Schema.Type<typeof CreateApiToken> {}

/** A token as changed: what is given is replaced. */
export const UpdateApiToken = Schema.Struct({
  toolLoading: Schema.optionalKey(ToolLoading),
  tags: Schema.optionalKey(ContextTag.ContextTags),
});
export interface UpdateApiToken extends Schema.Schema.Type<typeof UpdateApiToken> {}

/** An OAuth client the user let act for them on one machine (on the consent page). Revoked with its machine. */
export const OAuthGrant = Schema.Struct({
  clientId: Schema.String,
  /** The name the client registered with, else its ID. */
  clientName: Schema.String,
  machine: Machine.Machine,
  toolLoading: ToolLoading,
  /** Context tags every connection through the grant carries. */
  tags: Schema.Array(ContextTag.ContextTag),
});
export interface OAuthGrant extends Schema.Schema.Type<typeof OAuthGrant> {}

/** A grant's settings as changed: what is given is replaced. */
export const UpdateOAuthGrant = Schema.Struct({
  toolLoading: Schema.optionalKey(ToolLoading),
  tags: Schema.optionalKey(ContextTag.ContextTags),
});
export interface UpdateOAuthGrant extends Schema.Schema.Type<typeof UpdateOAuthGrant> {}

export class OAuthGrantNotFound extends Schema.TaggedError<OAuthGrantNotFound>()(
  "OAuthGrantNotFound",
  { clientId: Schema.String, machineId: Schema.String },
  { httpApiStatus: 404 },
) {}

/** A token just created, with its secret: the only time the secret leaves the server. */
export const CreatedApiToken = Schema.Struct({
  token: ApiToken,
  secret: Schema.String,
});
export interface CreatedApiToken extends Schema.Schema.Type<typeof CreatedApiToken> {}

export class ApiTokenNotFound extends Schema.TaggedError<ApiTokenNotFound>()(
  "ApiTokenNotFound",
  { tokenId: Schema.String },
  { httpApiStatus: 404 },
) {}
