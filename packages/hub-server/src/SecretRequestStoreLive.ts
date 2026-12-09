import * as Resource from "@agx-hub/domain/Resource";
import * as SecretRequest from "@agx-hub/domain/SecretRequest";
import * as Session from "@agx-hub/domain/Session";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import * as SqlSchema from "effect/sql/SqlSchema";
import * as Database from "./Database.ts";
import { SecretRequestStore } from "./SecretRequestStore.ts";
import type { StoredRequest } from "./SecretRequestStore.ts";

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

export const makeSecretRequestStore = Effect.fn("makeSecretRequestStore")(function* () {
  const sql = yield* SqlClient.SqlClient;

  const findRow = SqlSchema.findOneOption({
    Request: Schema.Struct({
      id: Schema.String,
      userId: Session.UserId,
      organizationId: Session.OrganizationId,
    }),
    Result: Row,
    execute: ({ id, userId, organizationId }) => sql`
      SELECT id, organization_id, user_id, resource_id, connection_name, kind, expires_at, used_at
      FROM secret_requests r
      WHERE id = ${id} AND user_id = ${userId} AND organization_id = ${organizationId}
    `,
  });

  const claimRow = SqlSchema.findAll({
    Request: Schema.Struct({ id: Schema.String, at: Schema.DateTimeUtcFromDate }),
    Result: Schema.Struct({ id: Schema.String }),
    execute: ({ id, at }) => sql`
      UPDATE secret_requests SET used_at = ${at}
      WHERE id = ${id} AND used_at IS NULL AND expires_at > ${at}
      RETURNING id
    `,
  });

  const insert = Effect.fn("SecretRequestStore.insert")(
    (request: Omit<StoredRequest, "usedAt">) =>
      sql`
        INSERT INTO secret_requests (id, organization_id, user_id, resource_id, connection_name, kind, expires_at)
        VALUES (${request.id}, ${request.organizationId}, ${request.userId}, ${request.resourceId},
                ${request.connection}, ${request.kind}, ${DateTime.toDateUtc(request.expiresAt)})
      `.pipe(Effect.asVoid),
    Database.failsAs("SecretRequestStore.insert"),
  );

  const findOwn = Effect.fn("SecretRequestStore.findOwn")(function* (request: {
    readonly id: SecretRequest.SecretRequestId;
    readonly userId: Session.UserId;
    readonly organizationId: Session.OrganizationId;
  }) {
    const found = yield* findRow(request);
    return Option.map(found, (row): StoredRequest => ({
      id: row.id,
      organizationId: row.organization_id,
      userId: row.user_id,
      resourceId: row.resource_id,
      connection: row.connection_name,
      kind: row.kind,
      expiresAt: row.expires_at,
      usedAt: row.used_at,
    }));
  }, Database.failsAs("SecretRequestStore.findOwn"));

  const claim = Effect.fn("SecretRequestStore.claim")(
    (id: SecretRequest.SecretRequestId, at: DateTime.Utc) =>
      Effect.map(claimRow({ id, at }), (claimed) => claimed.length > 0),
    Database.failsAs("SecretRequestStore.claim"),
  );

  const deleteSpent = Effect.fn("SecretRequestStore.deleteSpent")(function* (now: Date) {
    return (yield* sql`DELETE FROM secret_requests WHERE expires_at < ${now} OR used_at IS NOT NULL RETURNING id`)
      .length;
  }, Database.failsAs("SecretRequestStore.deleteSpent"));

  return SecretRequestStore.of({ insert, findOwn, claim, deleteSpent });
});

export const SecretRequestStoreLive = Layer.effect(SecretRequestStore, makeSecretRequestStore());
