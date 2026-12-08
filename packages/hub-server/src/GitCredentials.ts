/**
 * The credentials agx hub fetches private skill repositories with: a Git skill source's `credentialId` names a shared
 * credential (the organization's or a team's), or for a personal source a personal Git credential of its owner (one
 * bound to no server), of kind `bearer` or `headers`; agx hub sends it over HTTP(S) only. A personal credential
 * never fetches for an organization's source: what it reads would reach everyone that source serves.
 *
 * - `bearer`: HTTP Basic with the user `x-access-token` and the token as password, which GitHub, GitLab, Gitea and
 *   Azure DevOps accept for personal access tokens (the user name is ignored or must be that one); a bare
 *   `Authorization: Bearer` header is refused by most Git hosts for Git over HTTP.
 * - `headers`: sent verbatim, for anything else (Bitbucket's `Authorization: Basic x-token-auth:…`, a host that does
 *   take `Bearer`, a proxy's own header).
 *
 * SSH is not offered: an SSH key also needs the host's key pinned (`known_hosts`), or agx hub would trust whichever
 * host answers, and every Git host serves HTTPS with tokens. `Git` keeps the secret out of process arguments and logs.
 */
import { Skill } from "@agx-hub/domain";
import type { Session } from "@agx-hub/domain";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Base64 from "effect/encoding/Base64";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import * as SqlSchema from "effect/sql/SqlSchema";
import * as Encryption from "./Encryption.ts";
import * as Live from "./Live.ts";
import type * as Git from "./Git.ts";
import * as UpstreamCredentials from "./UpstreamCredentials.ts";
import type * as Database from "./Database.ts";

const CredentialRow = Schema.Struct({
  id: Schema.String,
  name: Schema.String,
  owner: Schema.Literals(["User", "Org", "Team"]),
  user_id: Schema.NullOr(Schema.String),
  resource_id: Schema.NullOr(Schema.String),
  sealed: Schema.Uint8Array,
});

const refused = (message: string) => new Skill.SkillImportFailed({ message });

/** The headers of a bearer token for Git over HTTP: Basic `x-access-token:<token>` (see the module docs). */
export const bearerHeaders = (token: string): Git.Auth => ({
  headers: [["Authorization", `Basic ${Base64.encode(new TextEncoder().encode(`x-access-token:${token}`))}`]],
});

/** Whose a credential is: one user's (personal), or the organization's or a team's (`Shared`). */
export const CredentialOwner = Schema.TaggedUnion({ User: { userId: Schema.String }, Shared: {} });
export type CredentialOwner = typeof CredentialOwner.Type;

export class GitCredentials extends Context.Service<
  GitCredentials,
  {
    /**
     * What to authenticate to `url` with for a source of the organization naming `credentialId`, owned by
     * `sourceOwner` (`null` for the organization's); `undefined` for none. Fails when the credential is not one such a
     * source may use, or the URL does not take one.
     */
    readonly authFor: (
      organizationId: Session.OrganizationId,
      url: string,
      credentialId: string | null,
      sourceOwner: Session.UserId | null,
    ) => Effect.Effect<Git.Auth | undefined, Skill.SkillImportFailed | Database.Failure>;
    /**
     * Whose the credential is: `User` (with the user) for a personal one, `Shared` for the organization's or a
     * team's; `None` when the organization has no such credential.
     */
    readonly ownerOf: (
      organizationId: Session.OrganizationId,
      credentialId: string,
    ) => Effect.Effect<Option.Option<CredentialOwner>, Database.Failure>;
  }
>()("@agx-hub/server/GitCredentials") {}

export const make = Effect.fn("GitCredentials.make")(function* () {
  const sql = yield* SqlClient.SqlClient;
  const encryption = yield* Encryption.Encryption;

  const find = SqlSchema.findOneOption({
    Request: Schema.Struct({ organizationId: Schema.String, credentialId: Schema.String }),
    Result: CredentialRow,
    execute: ({ organizationId, credentialId }) => sql`
      SELECT id, name, owner, user_id, resource_id, sealed FROM ${sql.literal(Live.credentials)} c
      WHERE id = ${credentialId} AND organization_id = ${organizationId}
    `,
  });

  const authFor = Effect.fn("GitCredentials.authFor")(function* (
    organizationId: Session.OrganizationId,
    url: string,
    credentialId: string | null,
    sourceOwner: Session.UserId | null,
  ) {
    if (credentialId === null) {
      return undefined;
    }
    if (!/^https?:\/\//i.test(url)) {
      return yield* refused(
        "A credential is sent over HTTPS only; use the repository's https:// URL (SSH keys are not supported)",
      );
    }
    const found = yield* find({ organizationId, credentialId });
    if (Option.isNone(found)) {
      return yield* refused(`No credential ${credentialId} in this organization`);
    }
    const row = found.value;
    if (row.owner === "User") {
      if (sourceOwner === null) {
        return yield* refused(
          `${row.name} is a personal credential: it fetches only a personal source, whose skills stay its owner's until shared`,
        );
      }
      if (row.user_id !== sourceOwner || row.resource_id !== null) {
        return yield* refused(`No Git credential ${credentialId} of the source's owner`);
      }
    }
    const secret = yield* UpstreamCredentials.openSecret(encryption, row.id, row.sealed);
    const auth = UpstreamCredentials.Secret.match(secret, {
      Bearer: ({ token }): Git.Auth | undefined => bearerHeaders(token),
      Headers: ({ headers }): Git.Auth | undefined => ({ headers: Object.entries(headers) }),
      None: () => undefined,
      OAuth: () => undefined,
    });
    if (auth === undefined) {
      return yield* refused(`Credential ${row.name} is not a token or headers; skill sources take one of those`);
    }
    if (auth.headers.some(([name, value]) => /[\r\n]/.test(name) || /[\r\n]/.test(value))) {
      return yield* refused(`Credential ${row.name} holds a header with a line break`);
    }
    return auth;
  });

  const ownerOf = Effect.fn("GitCredentials.ownerOf")(function* (
    organizationId: Session.OrganizationId,
    credentialId: string,
  ) {
    const found = yield* find({ organizationId, credentialId });
    return Option.map(found, (row): CredentialOwner =>
      row.owner === "User" && row.user_id !== null
        ? CredentialOwner.cases.User.make({ userId: row.user_id })
        : CredentialOwner.cases.Shared.make({}),
    );
  });

  return GitCredentials.of({ authFor, ownerOf });
});

export const layer: Layer.Layer<GitCredentials, never, SqlClient.SqlClient | Encryption.Encryption> = Layer.effect(
  GitCredentials,
  make(),
);
