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
import type * as Skill from "@agx-hub/domain/Skill";
import type * as Session from "@agx-hub/domain/Session";
import * as Context from "effect/Context";
import type * as Effect from "effect/Effect";
import * as Base64 from "effect/encoding/Base64";
import type * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import type * as Git from "./Git.ts";
import type * as Database from "./Database.ts";
import type * as Encryption from "./Encryption.ts";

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
    ) => Effect.Effect<Git.Auth | undefined, Skill.SkillImportFailed | Database.DatabaseError | Encryption.OpenFailure>;
    /**
     * Whose the credential is: `User` (with the user) for a personal one, `Shared` for the organization's or a
     * team's; `None` when the organization has no such credential.
     */
    readonly ownerOf: (
      organizationId: Session.OrganizationId,
      credentialId: string,
    ) => Effect.Effect<Option.Option<CredentialOwner>, Database.DatabaseError>;
  }
>()("@agx-hub/server/GitCredentials") {}
