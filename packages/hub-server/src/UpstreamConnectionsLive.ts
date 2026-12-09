import * as Credential from "@agx-hub/domain/Credential";
import * as Resource from "@agx-hub/domain/Resource";
import * as Session from "@agx-hub/domain/Session";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import * as SqlSchema from "effect/sql/SqlSchema";
import * as Configuration from "./Configuration.ts";
import * as CredentialStore from "./CredentialStore.ts";
import * as Encryption from "./Encryption.ts";
import * as Organizations from "./Organizations.ts";
import * as UpstreamAccess from "./UpstreamAccess.ts";
import * as UpstreamSignIn from "./UpstreamSignIn.ts";
import * as MemberAccess from "./MemberAccess.ts";
import { UpstreamConnections } from "./UpstreamConnections.ts";

type Member = MemberAccess.Member;

const serverSecretRecord = (organizationId: string, resourceId: string) =>
  `server-secret:${organizationId}:${resourceId}`;

/** A personal credential's name: its server's, with the connection's unless it is `default`. */
const personalName = (resource: Resource.Resource, connection: Resource.ConnectionName) =>
  connection === Resource.defaultConnection ? resource.name : `${resource.name} (${connection})`;

/** What finds one of a member's connections. */
const personalKey = (member: Member, resourceId: Resource.ResourceId, connection: Resource.ConnectionName) => ({
  organizationId: member.membership.id,
  userId: member.userId,
  resourceId,
  connection,
});

/** The user's connections to a server, `default` first, then by name. */
const byName = (a: CredentialStore.Row, b: CredentialStore.Row) =>
  Number(b.connection_name === Resource.defaultConnection) - Number(a.connection_name === Resource.defaultConnection) ||
  (a.connection_name ?? "").localeCompare(b.connection_name ?? "");

/** The user's connections to a server in the order they put them in, those never placed after, `byName`. */
const byPosition = (a: CredentialStore.Row, b: CredentialStore.Row) =>
  (a.position ?? Number.POSITIVE_INFINITY) - (b.position ?? Number.POSITIVE_INFINITY) || byName(a, b);

const invalid = (message: string) => new Session.InvalidRequest({ message });

interface ServerEntry {
  readonly resource: Resource.Resource;
  readonly spec: UpstreamAccess.McpServerSpec;
  readonly methods: ReadonlyArray<Resource.PersonalMethod>;
}

export const makeUpstreamConnections = Effect.fn("makeUpstreamConnections")(function* () {
  const store = yield* CredentialStore.CredentialStore;
  const signIn = yield* UpstreamSignIn.UpstreamSignIn;
  const sql = yield* SqlClient.SqlClient;
  const encryption = yield* Encryption.Encryption;
  const configuration = yield* Configuration.Configuration;
  const organizations = yield* Organizations.Organizations;

  /** The MCP servers the member sees that allow a personal method. */
  const personalServers = Effect.fn("UpstreamCredentials.personalServers")(function* (member: Member) {
    const resources = yield* configuration.listResources(member.membership.id);
    const manages = MemberAccess.isManager(member.membership);
    return resources.flatMap((resource): ReadonlyArray<ServerEntry> => {
      if (
        !Resource.ResourceSpec.guards.McpServer(resource.spec) ||
        !MemberAccess.visibleTo(resource, member.userId, manages)
      ) {
        return [];
      }
      const methods = Resource.personalMethods(resource.spec.auth);
      return methods.length === 0 ? [] : [{ resource, spec: resource.spec, methods }];
    });
  });

  const personalServer = Effect.fn("UpstreamCredentials.personalServer")(function* (
    member: Member,
    resourceId: Resource.ResourceId,
  ) {
    const found = (yield* personalServers(member)).find((server) => server.resource.id === resourceId);
    if (found === undefined) {
      return yield* new Resource.ResourceNotFound({ resourceId });
    }
    return found;
  });

  const teamIdsOf = (member: Member) =>
    Effect.map(organizations.teamsOf(member.membership.id, member.userId), (teams) => teams.map((team) => team.id));

  const connections = Effect.fn("UpstreamCredentials.connections")(function* (member: Member) {
    const [servers, rows, teamIds] = yield* Effect.all([
      personalServers(member),
      store.findVisible({ organizationId: member.membership.id, userId: member.userId }),
      teamIdsOf(member),
    ]);
    const target: UpstreamAccess.Target = { organizationId: member.membership.id, userId: member.userId, teamIds };
    return servers.map(({ resource, spec, methods }): Credential.ServerConnections => {
      const shared = UpstreamAccess.sharedFor(target, spec.auth, rows);
      return {
        resourceId: resource.id,
        name: resource.name,
        url: spec.url,
        methods: methods.map(({ key, kind, label, oauth }) => ({
          key,
          kind,
          label,
          redirect: oauth?.redirect ?? null,
        })),
        connections: rows
          .filter((row) => row.owner === "user" && row.resource_id === resource.id && row.connection_name !== null)
          .toSorted(byPosition)
          .map((row) => ({
            name: row.connection_name ?? Resource.defaultConnection,
            status: UpstreamAccess.statusOf(row, methods),
            method: row.auth_method,
            credential: CredentialStore.toCredential(row),
          })),
        shared: shared.row === null ? null : shared.row.name,
        anonymous: Resource.allowsAnonymous(spec.auth),
      };
    });
  });

  const serverConnections = Effect.fn("UpstreamCredentials.serverConnections")(function* (
    member: Member,
    resourceId: Resource.ResourceId,
  ) {
    const found = (yield* connections(member)).find((candidate) => candidate.resourceId === resourceId);
    if (found === undefined) {
      return yield* new Resource.ResourceNotFound({ resourceId });
    }
    return found;
  });

  /** Writes the member's connection to a server under a name, made with `method`, creating it on first use. */
  const writePersonal = Effect.fn("UpstreamCredentials.writePersonal")(function* (
    member: Member,
    resource: Resource.Resource,
    connection: Resource.ConnectionName,
    write: CredentialStore.Write,
    method: string,
  ) {
    const existing = yield* store.findPersonal(personalKey(member, resource.id, connection));
    const name = personalName(resource, connection);
    return yield* Option.match(existing, {
      onNone: () =>
        store.insert(
          member.membership.id,
          Credential.Owner.cases.User.make({ userId: member.userId }),
          resource.id,
          name,
          write,
          method,
          connection,
        ),
      onSome: (row) => store.rewrite(row, name, write, method),
    });
  });

  const connect = Effect.fn("UpstreamCredentials.connect")(function* (
    member: Member,
    resourceId: Resource.ResourceId,
    connection: Resource.ConnectionName,
    input: Credential.PersonalSecretInput,
  ) {
    const { resource, methods } = yield* personalServer(member, resourceId);
    const kind = Credential.PersonalSecretInput.match(input, { Bearer: () => "bearer", Headers: () => "headers" });
    const method = methods.find((candidate) => candidate.kind === kind);
    if (method === undefined) {
      return yield* invalid(`${resource.name} does not take personal ${kind === "bearer" ? "tokens" : "headers"}`);
    }
    const write = yield* CredentialStore.describe(
      Credential.PersonalSecretInput.match(input, {
        Bearer: ({ token }) => Credential.SecretInput.cases.Bearer.make({ token }),
        Headers: ({ headers }) => Credential.SecretInput.cases.Headers.make({ headers }),
      }),
    );
    yield* writePersonal(member, resource, connection, write, method.key);
    return yield* serverConnections(member, resourceId);
  });

  const rename = Effect.fn("UpstreamCredentials.renameConnection")(function* (
    member: Member,
    resourceId: Resource.ResourceId,
    connection: Resource.ConnectionName,
    name: Resource.ConnectionName,
  ) {
    const { resource } = yield* personalServer(member, resourceId);
    const existing = yield* store.findPersonal(personalKey(member, resourceId, connection));
    if (Option.isNone(existing)) {
      return yield* new Credential.ConnectionNotFound({ resourceId, connection });
    }
    if (name !== connection) {
      if (Option.isSome(yield* store.findPersonal(personalKey(member, resourceId, name)))) {
        return yield* new Credential.ConnectionNameTaken({ resourceId, connection: name });
      }
      yield* store.renameConnection(existing.value.id, name, personalName(resource, name));
    }
    return yield* serverConnections(member, resourceId);
  });

  /** Puts the member's connections to a server in the order of `names`; names of no connection of theirs are ignored. */
  const reorder = Effect.fn("UpstreamCredentials.reorderConnections")(function* (
    member: Member,
    resourceId: Resource.ResourceId,
    names: ReadonlyArray<Resource.ConnectionName>,
  ) {
    yield* personalServer(member, resourceId);
    yield* store.reorderConnections({
      organizationId: member.membership.id,
      userId: member.userId,
      resourceId,
      names,
    });
    return yield* serverConnections(member, resourceId);
  });

  const disconnect = Effect.fn("UpstreamCredentials.disconnect")(function* (
    member: Member,
    resourceId: Resource.ResourceId,
    connection: Resource.ConnectionName,
  ) {
    yield* personalServer(member, resourceId);
    const deleted = yield* store.deletePersonal(personalKey(member, resourceId, connection));
    yield* Effect.forEach(deleted, signIn.revoke, { discard: true });
  });

  const findServerSecret = SqlSchema.findOneOption({
    Request: Schema.Struct({
      organizationId: Session.OrganizationId,
      resourceId: Resource.ResourceId,
      method: Schema.String,
    }),
    Result: Schema.Struct({ sealed: Schema.Uint8Array }),
    execute: ({ organizationId, resourceId, method }) => sql`
      SELECT sealed FROM upstream_server_secrets s
      WHERE organization_id = ${organizationId} AND resource_id = ${resourceId} AND method_key = ${method}
    `,
  });

  // Every method's secret is sealed under the server's record: the methods of one server trust the same admins.
  const serverSecret = Effect.fn("UpstreamCredentials.serverSecret")(function* (
    organizationId: Session.OrganizationId,
    resourceId: Resource.ResourceId,
    method: string,
  ) {
    const found = yield* findServerSecret({ organizationId, resourceId, method });
    if (Option.isNone(found)) {
      return null;
    }
    const secret: string | null = yield* encryption
      .decryptString(found.value.sealed, serverSecretRecord(organizationId, resourceId))
      .pipe(Effect.orDie);
    return secret;
  });

  const authorize = Effect.fn("UpstreamCredentials.authorizeConnection")(function* (
    member: Member,
    resourceId: Resource.ResourceId,
    connection: Resource.ConnectionName,
    options: Credential.StartAuthorization,
  ) {
    const { resource, spec, methods } = yield* personalServer(member, resourceId);
    const method = methods.find(
      (candidate) => candidate.kind === "oauth" && (options.method === undefined || candidate.key === options.method),
    );
    const settings = method?.oauth ?? null;
    if (method === undefined || settings === null) {
      return yield* invalid(`${resource.name} does not sign in with that OAuth method`);
    }
    const existing = yield* store.findPersonal(personalKey(member, resourceId, connection));
    const fresh = Effect.flatMap(
      CredentialStore.describe(
        Credential.SecretInput.cases.OAuth.make({ serverUrl: spec.url, settings, clientSecret: null }),
      ),
      (write) => writePersonal(member, resource, connection, write, method.key),
    );
    // Keeps a grant the user has until the new sign-in replaces it; the settings follow the method's.
    const row = yield* Option.match(existing, {
      onSome: (found) =>
        found.kind === "oauth" && found.oauth_state !== null && found.auth_method === method.key
          ? store.changeOAuthState(found, { serverUrl: spec.url, settings })
          : fresh,
      onNone: () => fresh,
    });
    const clientSecret = yield* serverSecret(member.membership.id, resourceId, method.key);
    return yield* signIn.start(row, member.userId, settings, spec.url, clientSecret, options.returnTo);
  });

  const setClientSecret = Effect.fn("UpstreamCredentials.setClientSecret")(function* (
    organizationId: Session.OrganizationId,
    resourceId: Resource.ResourceId,
    method: string,
    clientSecret: string | null,
  ) {
    const resource = yield* configuration.getResource(organizationId, resourceId);
    if (
      !Resource.ResourceSpec.guards.McpServer(resource.spec) ||
      !Resource.personalMethods(resource.spec.auth).some((candidate) => candidate.key === method)
    ) {
      return yield* new Resource.ResourceNotFound({ resourceId });
    }
    if (clientSecret === null) {
      yield* sql`
        DELETE FROM upstream_server_secrets
        WHERE organization_id = ${organizationId} AND resource_id = ${resourceId} AND method_key = ${method}
      `;
      return;
    }
    const sealed = yield* encryption
      .encryptString(clientSecret, serverSecretRecord(organizationId, resourceId))
      .pipe(Effect.orDie);
    yield* sql`
      INSERT INTO upstream_server_secrets (organization_id, resource_id, method_key, sealed)
      VALUES (${organizationId}, ${resourceId}, ${method}, ${sealed})
      ON CONFLICT (organization_id, resource_id, method_key) DO UPDATE SET sealed = excluded.sealed
    `;
  });

  return UpstreamConnections.of({ connections, connect, rename, reorder, disconnect, authorize, setClientSecret });
});

export const UpstreamConnectionsLive = Layer.effect(UpstreamConnections, makeUpstreamConnections());
