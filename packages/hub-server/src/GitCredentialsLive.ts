import * as Skill from "@agx-hub/domain/Skill";
import type * as Session from "@agx-hub/domain/Session";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import * as SqlSchema from "effect/sql/SqlSchema";
import * as Encryption from "./Encryption.ts";
import type * as Git from "./Git.ts";
import * as CredentialStore from "./CredentialStore.ts";
import { CredentialOwner, GitCredentials, bearerHeaders } from "./GitCredentials.ts";

const CredentialRow = Schema.Struct({
  id: Schema.String,
  name: Schema.String,
  owner: Schema.Literals(["user", "org", "team"]),
  user_id: Schema.NullOr(Schema.String),
  resource_id: Schema.NullOr(Schema.String),
  sealed: Schema.Uint8Array,
});

const refused = (message: string) => new Skill.SkillImportFailed({ message });

export const makeGitCredentials = Effect.fn("makeGitCredentials")(function* () {
  const sql = yield* SqlClient.SqlClient;
  const encryption = yield* Encryption.Encryption;

  const find = SqlSchema.findOneOption({
    Request: Schema.Struct({ organizationId: Schema.String, credentialId: Schema.String }),
    Result: CredentialRow,
    execute: ({ organizationId, credentialId }) => sql`
      SELECT id, name, owner, user_id, resource_id, sealed FROM upstream_credentials c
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
    if (row.owner === "user") {
      if (sourceOwner === null) {
        return yield* refused(
          `${row.name} is a personal credential: it fetches only a personal source, whose skills stay its owner's until shared`,
        );
      }
      if (row.user_id !== sourceOwner || row.resource_id !== null) {
        return yield* refused(`No Git credential ${credentialId} of the source's owner`);
      }
    }
    const secret = yield* CredentialStore.openSecret(encryption, row.id, row.sealed);
    const auth = CredentialStore.Secret.match(secret, {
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
      row.owner === "user" && row.user_id !== null
        ? CredentialOwner.cases.User.make({ userId: row.user_id })
        : CredentialOwner.cases.Shared.make({}),
    );
  });

  return GitCredentials.of({ authFor, ownerOf });
});

export const GitCredentialsLive: Layer.Layer<GitCredentials, never, SqlClient.SqlClient | Encryption.Encryption> =
  Layer.effect(GitCredentials, makeGitCredentials());
