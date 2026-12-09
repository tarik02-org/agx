import * as Credential from "@agx-hub/domain/Credential";
import * as Resource from "@agx-hub/domain/Resource";
import * as SecretRequest from "@agx-hub/domain/SecretRequest";
import * as Session from "@agx-hub/domain/Session";
import * as Clock from "effect/Clock";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import * as SqlSchema from "effect/sql/SqlSchema";
import * as AuthConfig from "./AuthConfig.ts";
import * as RandomId from "./RandomId.ts";
import * as UpstreamCredentials from "./UpstreamCredentials.ts";
import type * as MemberAccess from "./MemberAccess.ts";
import { SecretRequests, lifetimeMillis } from "./SecretRequests.ts";

/** The web page a request is answered on. */
export const pagePath = (requestId: string) => `/secrets/${encodeURIComponent(requestId)}`;

const Row = Schema.Struct({
  id: SecretRequest.SecretRequestId,
  organization_id: Session.OrganizationId,
  user_id: Session.UserId,
  resource_id: Resource.ResourceId,
  connection_name: Resource.ConnectionName,
  kind: SecretRequest.SecretKind,
  expires_at: Schema.DateTimeUtcFromDate,
  used_at: Schema.NullOr(Schema.DateTimeUtcFromDate),
});
type Row = typeof Row.Type;

const kindOf = (secret: Credential.PersonalSecretInput): SecretRequest.SecretKind =>
  Credential.PersonalSecretInput.match(secret, {
    Bearer: (): SecretRequest.SecretKind => "bearer",
    Headers: (): SecretRequest.SecretKind => "headers",
  });

export const makeSecretRequests = Effect.fn("makeSecretRequests")(function* () {
  const sql = yield* SqlClient.SqlClient;
  const random = yield* SecureRandom.SecureRandom;
  const credentials = yield* UpstreamCredentials.UpstreamCredentials;
  const config = yield* AuthConfig.AuthConfig;

  const now = Effect.map(Clock.currentTimeMillis, (millis) => DateTime.toUtc(DateTime.makeUnsafe(millis)));

  const findRow = SqlSchema.findOneOption({
    Request: Schema.Struct({ id: Schema.String, userId: Session.UserId, organizationId: Session.OrganizationId }),
    Result: Row,
    execute: ({ id, userId, organizationId }) => sql`
      SELECT id, organization_id, user_id, resource_id, connection_name, kind, expires_at, used_at
      FROM secret_requests r
      WHERE id = ${id} AND user_id = ${userId} AND organization_id = ${organizationId}
    `,
  });

  /** The member's connection to a server; it says how they may connect. */
  const connectionOf = Effect.fn("SecretRequests.connectionOf")(function* (
    member: MemberAccess.Member,
    resourceId: Resource.ResourceId,
  ) {
    const found = (yield* credentials.connections(member)).find((candidate) => candidate.resourceId === resourceId);
    if (found === undefined) {
      return yield* new Resource.ResourceNotFound({ resourceId });
    }
    return found;
  });

  const statusOf = (row: Row, at: DateTime.Utc): SecretRequest.SecretRequest["status"] =>
    row.used_at !== null ? "used" : DateTime.isLessThanOrEqualTo(row.expires_at, at) ? "expired" : "open";

  const create = Effect.fn("SecretRequests.create")(function* (
    member: MemberAccess.Member,
    resourceId: Resource.ResourceId,
    connection: Resource.ConnectionName,
    kind: SecretRequest.SecretKind,
  ) {
    const server = yield* connectionOf(member, resourceId);
    if (!server.methods.some((method) => method.kind === kind)) {
      return yield* new Session.InvalidRequest({
        message: `${server.name} does not take personal ${kind === "bearer" ? "tokens" : "headers"}`,
      });
    }
    const id = yield* RandomId.make("sec_").pipe(Effect.provideService(SecureRandom.SecureRandom, random));
    const expiresAt = DateTime.add(yield* now, { milliseconds: lifetimeMillis });
    yield* sql`
      INSERT INTO secret_requests (id, organization_id, user_id, resource_id, connection_name, kind, expires_at)
      VALUES (${id}, ${member.membership.id}, ${member.userId}, ${resourceId}, ${connection}, ${kind},
              ${DateTime.toDateUtc(expiresAt)})
    `;
    // SAFETY: the ID was generated above in the `SecretRequestId` format.
    const requestId = id as SecretRequest.SecretRequestId;
    return { id: requestId, url: `${config.publicUrl.origin}${pagePath(requestId)}`, expiresAt };
  });

  const ownRow = Effect.fn("SecretRequests.ownRow")(function* (
    member: MemberAccess.Member,
    requestId: SecretRequest.SecretRequestId,
  ) {
    const found = yield* findRow({ id: requestId, userId: member.userId, organizationId: member.membership.id });
    if (Option.isNone(found)) {
      return yield* new SecretRequest.SecretRequestNotFound({ requestId });
    }
    return found.value;
  });

  const get = Effect.fn("SecretRequests.get")(function* (
    member: MemberAccess.Member,
    requestId: SecretRequest.SecretRequestId,
  ) {
    const row = yield* ownRow(member, requestId);
    const connection = yield* connectionOf(member, row.resource_id).pipe(
      Effect.catchTag("ResourceNotFound", () => Effect.fail(new SecretRequest.SecretRequestNotFound({ requestId }))),
    );
    const request: SecretRequest.SecretRequest = {
      id: row.id,
      resourceId: row.resource_id,
      serverName: connection.name,
      serverUrl: connection.url,
      connection: row.connection_name,
      kind: row.kind,
      expiresAt: row.expires_at,
      status: statusOf(row, yield* now),
    };
    return request;
  });

  const submit = Effect.fn("SecretRequests.submit")(function* (
    member: MemberAccess.Member,
    requestId: SecretRequest.SecretRequestId,
    secret: Credential.PersonalSecretInput,
  ) {
    const row = yield* ownRow(member, requestId);
    if (row.kind !== kindOf(secret)) {
      return yield* new Session.InvalidRequest({
        message: row.kind === "bearer" ? "This link takes a token" : "This link takes headers",
      });
    }
    const at = yield* now;
    // Claimed and stored together: a connection that fails to store leaves the link open for another try.
    return yield* sql.withTransaction(
      Effect.gen(function* () {
        const claimed = yield* sql<{ id: string }>`
          UPDATE secret_requests SET used_at = ${DateTime.toDateUtc(at)}
          WHERE id = ${requestId} AND used_at IS NULL AND expires_at > ${DateTime.toDateUtc(at)}
          RETURNING id
        `;
        if (claimed.length === 0) {
          const status = statusOf(row, at);
          return yield* new SecretRequest.SecretRequestClosed({
            requestId,
            status: status === "open" ? "used" : status,
          });
        }
        return yield* credentials.connect(member, row.resource_id, row.connection_name, secret);
      }),
    );
  });

  return SecretRequests.of({ create, get, submit });
});

export const SecretRequestsLive: Layer.Layer<
  SecretRequests,
  never,
  SqlClient.SqlClient | UpstreamCredentials.UpstreamCredentials | AuthConfig.AuthConfig
> = Layer.effect(SecretRequests, makeSecretRequests()).pipe(Layer.provide(SecureRandom.layerWebCrypto));
