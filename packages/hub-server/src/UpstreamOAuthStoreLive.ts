import * as Credential from "@agx-hub/domain/Credential";
import * as Resource from "@agx-hub/domain/Resource";
import * as Session from "@agx-hub/domain/Session";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import * as SqlSchema from "effect/sql/SqlSchema";
import * as Database from "./Database.ts";
import { UpstreamOAuthStore } from "./UpstreamOAuthStore.ts";
import type { ClientKey, Flow, StoredClient } from "./UpstreamOAuthStore.ts";

const ClientKeySchema = Schema.Struct({
  organizationId: Session.OrganizationId,
  userId: Session.UserId,
  resourceId: Resource.ResourceId,
});

const ClientRow = Schema.Struct({
  issuer: Schema.String,
  redirect_uri: Schema.String,
  sealed: Schema.Uint8Array,
  granted: Schema.Boolean,
});

const FlowRow = Schema.Struct({
  credential_id: Credential.CredentialId,
  sealed: Schema.Uint8Array,
  expires_at: Schema.DateTimeUtcFromDate,
});

export const makeUpstreamOAuthStore = Effect.fn("makeUpstreamOAuthStore")(function* () {
  const sql = yield* SqlClient.SqlClient;

  const findClientRow = SqlSchema.findOneOption({
    Request: ClientKeySchema,
    Result: ClientRow,
    execute: ({ organizationId, userId, resourceId }) => sql`
      SELECT issuer, redirect_uri, sealed, granted_at IS NOT NULL AS granted
      FROM upstream_oauth_clients c
      WHERE organization_id = ${organizationId} AND user_id = ${userId} AND resource_id = ${resourceId}
    `,
  });

  const takeFlowRow = SqlSchema.findOneOption({
    Request: Schema.Struct({ state: Schema.String, userId: Session.UserId }),
    Result: FlowRow,
    execute: ({ state, userId }) => sql`
      DELETE FROM upstream_oauth_flows WHERE state = ${state} AND user_id = ${userId}
      RETURNING credential_id, sealed, expires_at
    `,
  });

  const findClient = Effect.fn("UpstreamOAuthStore.findClient")(function* (key: ClientKey) {
    const found = yield* findClientRow(key);
    return Option.map(found, (row): StoredClient => ({
      issuer: row.issuer,
      redirectUri: row.redirect_uri,
      sealed: row.sealed,
      granted: row.granted,
    }));
  }, Database.failsAs("UpstreamOAuthStore.findClient"));

  const putClient = Effect.fn("UpstreamOAuthStore.putClient")(
    (key: ClientKey, client: Omit<StoredClient, "granted">) =>
      sql`
        INSERT INTO upstream_oauth_clients (organization_id, user_id, resource_id, issuer, redirect_uri, sealed)
        VALUES (${key.organizationId}, ${key.userId}, ${key.resourceId}, ${client.issuer}, ${client.redirectUri},
                ${client.sealed})
        ON CONFLICT (organization_id, resource_id, user_id) DO UPDATE
        SET issuer = excluded.issuer, redirect_uri = excluded.redirect_uri, sealed = excluded.sealed, created_at = now(),
          granted_at = NULL
      `.pipe(Effect.asVoid),
    Database.failsAs("UpstreamOAuthStore.putClient"),
  );

  const markGranted = Effect.fn("UpstreamOAuthStore.markGranted")(
    (key: ClientKey) =>
      sql`
        UPDATE upstream_oauth_clients SET granted_at = now()
        WHERE user_id = ${key.userId} AND organization_id = ${key.organizationId} AND resource_id = ${key.resourceId}
      `.pipe(Effect.asVoid),
    Database.failsAs("UpstreamOAuthStore.markGranted"),
  );

  const removeClient = Effect.fn("UpstreamOAuthStore.removeClient")(
    (key: ClientKey) =>
      sql`
        DELETE FROM upstream_oauth_clients
        WHERE user_id = ${key.userId} AND organization_id = ${key.organizationId} AND resource_id = ${key.resourceId}
      `.pipe(Effect.asVoid),
    Database.failsAs("UpstreamOAuthStore.removeClient"),
  );

  const insertFlow = Effect.fn("UpstreamOAuthStore.insertFlow")(
    (flow: Flow) =>
      sql`
        INSERT INTO upstream_oauth_flows (state, credential_id, user_id, sealed, expires_at)
        VALUES (${flow.state}, ${flow.credentialId}, ${flow.userId}, ${flow.sealed}, ${DateTime.toDateUtc(flow.expiresAt)})
      `.pipe(Effect.asVoid),
    Database.failsAs("UpstreamOAuthStore.insertFlow"),
  );

  const takeFlow = Effect.fn("UpstreamOAuthStore.takeFlow")(function* (request: {
    readonly state: string;
    readonly userId: Session.UserId;
  }) {
    const found = yield* takeFlowRow(request);
    return Option.map(found, (row): Flow => ({
      state: request.state,
      credentialId: row.credential_id,
      userId: request.userId,
      sealed: row.sealed,
      expiresAt: row.expires_at,
    }));
  }, Database.failsAs("UpstreamOAuthStore.takeFlow"));

  const deleteExpiredFlows = Effect.fn("UpstreamOAuthStore.deleteExpiredFlows")(function* (now: Date) {
    return (yield* sql`DELETE FROM upstream_oauth_flows WHERE expires_at < ${now} RETURNING state`).length;
  }, Database.failsAs("UpstreamOAuthStore.deleteExpiredFlows"));

  return UpstreamOAuthStore.of({
    findClient,
    putClient,
    markGranted,
    removeClient,
    insertFlow,
    takeFlow,
    deleteExpiredFlows,
  });
});

export const UpstreamOAuthStoreLive = Layer.effect(UpstreamOAuthStore, makeUpstreamOAuthStore());
