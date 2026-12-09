/**
 * Which credential agx hub reaches an upstream server with for a user, and the `HttpClient` middleware that
 * authenticates its requests with it.
 */
import * as Credential from "@agx-hub/domain/Credential";
import * as Resource from "@agx-hub/domain/Resource";
import type * as Session from "@agx-hub/domain/Session";
import type * as Team from "@agx-hub/domain/Team";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientError from "effect/http/HttpClientError";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as CredentialStore from "./CredentialStore.ts";
import type * as UpstreamSignIn from "./UpstreamSignIn.ts";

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
interface SharedPick {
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

/** What decides whether pooled connections can be reused: for OAuth the grant is read per request. */
const keyOf = (row: CredentialStore.Row) =>
  row.kind === "oauth" ? row.id : `${row.id}@${DateTime.toEpochMillis(row.updated_at)}`;

/** The middleware fails inside the SDK's fetch, whose errors are `HttpClientError`s; the cause keeps the reason. */
const asTransportError =
  (request: HttpClientRequest.HttpClientRequest) =>
  (error: UpstreamSignIn.UpstreamUnauthorized): HttpClientError.HttpClientError =>
    new HttpClientError.HttpClientError({
      reason: new HttpClientError.TransportError({ request, cause: error, description: error.description }),
    });

const bearerOf = (request: HttpClientRequest.HttpClientRequest): string =>
  (request.headers["authorization"] ?? "").replace(/^Bearer\s+/i, "");

const identity: Transform = (client) => client;

export const make = (store: CredentialStore.Store, signIn: UpstreamSignIn.SignIn) => {
  const access = Effect.fn("UpstreamCredentials.access")(function* (
    target: Target,
    server: McpServerSpec,
    resource: Pick<Resource.Resource, "id" | "ownerId">,
    connection: Resource.ConnectionName,
  ) {
    const methods = Resource.personalMethods(server.auth);
    if (methods.length > 0) {
      const personal = yield* store.findPersonal({
        organizationId: target.organizationId,
        userId: target.userId,
        resourceId: resource.id,
        connection,
      });
      if (Option.isSome(personal) && statusOf(personal.value, methods) === "connected") {
        return Access.cases.Ready.make({
          credentialId: personal.value.id,
          key: keyOf(personal.value),
          via: "personal",
          credentialName: null,
        });
      }
      // A connection other than `default` is the user's own: nothing shared or anonymous stands in for it.
      if (connection !== Resource.defaultConnection) {
        return Access.cases.NeedsConnection.make({ kinds: [...new Set(methods.map((method) => method.kind))] });
      }
    }
    // A personal server goes wherever its owner points it, so a shared credential on one is never sent (creating and
    // updating refuse one too).
    const ids = Resource.sharedCredentialIds(server.auth);
    const personalServer = resource.ownerId !== null;
    const sharedRows =
      ids.length === 0 || personalServer ? [] : yield* store.findShared({ organizationId: target.organizationId, ids });
    const shared: SharedPick = personalServer
      ? { row: null, reasons: ids.length === 0 ? [] : ["a personal server uses no shared credential"] }
      : sharedFor(target, server.auth, sharedRows);
    if (shared.row !== null) {
      return Access.cases.Ready.make({
        credentialId: shared.row.id,
        key: keyOf(shared.row),
        via: "shared",
        credentialName: shared.row.name,
      });
    }
    if (Resource.allowsAnonymous(server.auth)) {
      return Access.cases.Ready.make({ credentialId: null, key: "none", via: "anonymous", credentialName: null });
    }
    if (methods.length > 0) {
      return Access.cases.NeedsConnection.make({ kinds: [...new Set(methods.map((method) => method.kind))] });
    }
    const reason = shared.reasons.join("; ");
    return Access.cases.Unavailable.make({
      reason:
        reason === "" ? "No credential of it applies to you" : `${reason.charAt(0).toUpperCase()}${reason.slice(1)}`,
    });
  });

  /** Sends the grant's access token, refreshing it when it expired or the server answers 401, and retries once. */
  const oauthTransform =
    (credentialId: string): Transform =>
    (client) => {
      const withToken = HttpClient.mapRequestEffect(client, (request) =>
        Effect.map(signIn.token(credentialId), (token) => HttpClientRequest.bearerToken(request, token)).pipe(
          Effect.catchTags({ SqlError: Effect.die, SchemaError: Effect.die }),
          Effect.mapError(asTransportError(request)),
        ),
      );
      return HttpClient.transform(withToken, (response, request) =>
        Effect.filterOrElse(
          response,
          (answered) => answered.status !== 401,
          () =>
            signIn.refresh(credentialId, bearerOf(request)).pipe(
              Effect.catchTags({ SqlError: Effect.die, SchemaError: Effect.die }),
              Effect.mapError(asTransportError(request)),
              Effect.flatMap((token) => client.execute(HttpClientRequest.bearerToken(request, token))),
            ),
        ),
      );
    };

  const transform = Effect.fn("UpstreamCredentials.transform")(function* (
    credentialId: Credential.CredentialId | null,
  ) {
    if (credentialId === null) {
      return identity;
    }
    const row = yield* store.getRow(credentialId);
    const secret = yield* store.unseal(row);
    return CredentialStore.Secret.match(secret, {
      None: (): Transform => (client) => client,
      Bearer:
        ({ token }): Transform =>
        (client) =>
          HttpClient.mapRequest(client, HttpClientRequest.bearerToken(token)),
      Headers:
        ({ headers }): Transform =>
        (client) =>
          HttpClient.mapRequest(client, HttpClientRequest.setHeaders(headers)),
      OAuth: (): Transform => oauthTransform(credentialId),
    });
  });

  return { access, transform };
};
