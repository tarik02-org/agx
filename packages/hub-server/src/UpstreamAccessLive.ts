import type * as Credential from "@agx-hub/domain/Credential";
import * as Resource from "@agx-hub/domain/Resource";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientError from "effect/http/HttpClientError";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as CredentialStore from "./CredentialStore.ts";
import * as Unexpected from "./Unexpected.ts";
import * as UpstreamSignIn from "./UpstreamSignIn.ts";
import { Access, UpstreamAccess, sharedFor, statusOf } from "./UpstreamAccess.ts";
import type { McpServerSpec, SharedPick, Target, Transform } from "./UpstreamAccess.ts";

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

export const makeUpstreamAccess = Effect.fn("makeUpstreamAccess")(function* () {
  const store = yield* CredentialStore.CredentialStore;
  const signIn = yield* UpstreamSignIn.UpstreamSignIn;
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

  /**
   * Sends the grant's access token, refreshing it when it expired or the server answers 401, and retries once. The
   * middleware runs inside the MCP SDK's fetch, whose only failure is an `HttpClientError`: it is the edge of the
   * hub's own failures (`Unexpected`), which cannot travel further typed.
   */
  const oauthTransform =
    (credentialId: string): Transform =>
    (client) => {
      const withToken = HttpClient.mapRequestEffect(client, (request) =>
        Effect.map(signIn.token(credentialId), (token) => HttpClientRequest.bearerToken(request, token)).pipe(
          Unexpected.orDie,
          Effect.mapError(asTransportError(request)),
        ),
      );
      return HttpClient.transform(withToken, (response, request) =>
        Effect.filterOrElse(
          response,
          (answered) => answered.status !== 401,
          () =>
            signIn.refresh(credentialId, bearerOf(request)).pipe(
              Unexpected.orDie,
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

  return UpstreamAccess.of({ access, transform });
});

export const UpstreamAccessLive = Layer.effect(UpstreamAccess, makeUpstreamAccess());
