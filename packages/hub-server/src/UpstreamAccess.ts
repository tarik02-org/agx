/**
 * Which credential agx hub reaches an upstream server with for a user, and the `HttpClient` middleware that
 * authenticates its requests with it.
 */
import * as Credential from "@agx-hub/domain/Credential";
import * as Resource from "@agx-hub/domain/Resource";
import type * as Session from "@agx-hub/domain/Session";
import type * as Team from "@agx-hub/domain/Team";
import * as Context from "effect/Context";
import type * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import type * as HttpClient from "effect/http/HttpClient";
import type * as CredentialStore from "./CredentialStore.ts";
import type * as Database from "./Database.ts";
import type * as Encryption from "./Encryption.ts";

/** Who agx hub reaches an upstream server for: a user in an organization, with the teams they are in. */
export interface Target {
  readonly organizationId: Session.OrganizationId;
  readonly userId: Session.UserId;
  readonly teamIds: ReadonlyArray<Team.TeamId>;
}

/**
 * Whether agx hub can reach a server for a target, and with what, trying the server's methods in this order: the
 * user's personal connection, then the first of its shared credentials that applies to them (the organization's, or a
 * team's they are in, signed in if OAuth), then no credential when it allows `None`.
 *
 * - `Ready`: with the credential (`null`: none) it found (`via`); `key` changes when what it sends does, so pooled
 *   connections made with an older secret are not reused;
 * - `NeedsConnection`: nothing applies, and the user may connect with one of `kinds` (or must sign in again);
 * - `Unavailable`: nothing applies and the user cannot connect themselves; `reason` says why.
 */
export const Access = Schema.TaggedUnion({
  Ready: {
    credentialId: Schema.NullOr(Credential.CredentialId),
    key: Schema.String,
    via: Schema.Literals(["personal", "shared", "anonymous"]),
    credentialName: Schema.NullOr(Schema.String),
  },
  NeedsConnection: { kinds: Schema.Array(Resource.PersonalKind) },
  Unavailable: { reason: Schema.String },
});
export type Access = typeof Access.Type;

/** The shared credential a server uses for a target, if one applies, and why each one before it did not. */
export interface SharedPick {
  readonly row: CredentialStore.Row | null;
  readonly reasons: ReadonlyArray<string>;
}

/** Middleware that authenticates agx hub's requests to an upstream server. */
export type Transform = (client: HttpClient.HttpClient) => HttpClient.HttpClient;

export type McpServerSpec = typeof Resource.ResourceSpec.cases.McpServer.Type;

/** Where a personal credential stands for a server: made with one of its methods, and signed in if OAuth. */
export const statusOf = (
  row: CredentialStore.Row | undefined,
  methods: ReadonlyArray<Resource.PersonalMethod>,
): Credential.ConnectionStatus => {
  const method = methods.find((candidate) => candidate.key === row?.auth_method);
  if (row === undefined || method === undefined || row.kind !== method.kind) {
    return "not_connected";
  }
  if (method.kind !== "oauth") {
    return "connected";
  }
  return row.oauth_state?.connected === true ? "connected" : row.oauth_state?.lastError ? "error" : "not_connected";
};

/**
 * The first of a server's shared credentials that applies to the target, among `rows` (the organization's shared
 * credentials), and why the others did not, for when none does.
 */
export const sharedFor = (
  target: Target,
  auth: Resource.McpAuth,
  rows: ReadonlyArray<CredentialStore.Row>,
): SharedPick => {
  const reasons: Array<string> = [];
  for (const credentialId of Resource.sharedCredentialIds(auth)) {
    const row = rows.find(
      (candidate) =>
        candidate.id === credentialId &&
        candidate.organization_id === target.organizationId &&
        candidate.owner !== "user",
    );
    if (row === undefined) {
      reasons.push(`its shared credential ${credentialId} does not exist`);
    } else if (row.team_id !== null && !target.teamIds.includes(row.team_id)) {
      reasons.push(`its credential ${row.name} belongs to a team you are not in`);
    } else if (row.kind === "oauth" && row.oauth_state?.connected !== true) {
      reasons.push(
        `its shared credential ${row.name} is not signed in; an owner or admin signs it in on the Connections page`,
      );
    } else {
      return { row, reasons };
    }
  }
  return { row: null, reasons };
};

/** Which credential agx hub reaches an upstream server with, and the middleware that authenticates with it. */
export class UpstreamAccess extends Context.Service<
  UpstreamAccess,
  {
    /** Whether, and with what, agx hub reaches a server for a target, with one of the target's connections to it. */
    readonly access: (
      target: Target,
      server: McpServerSpec,
      resource: Pick<Resource.Resource, "id" | "ownerId">,
      connection: Resource.ConnectionName,
    ) => Effect.Effect<Access, Database.DatabaseError>;
    /** The middleware that authenticates requests with a credential (`Ready.credentialId`). */
    readonly transform: (
      credentialId: Credential.CredentialId | null,
    ) => Effect.Effect<Transform, Database.DatabaseError | Encryption.OpenFailure>;
  }
>()("@agx-hub/server/UpstreamAccess") {}
