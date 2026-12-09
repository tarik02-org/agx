import * as Resource from "@agx-hub/domain/Resource";
import * as Session from "@agx-hub/domain/Session";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import * as SqlSchema from "effect/sql/SqlSchema";
import * as Database from "./Database.ts";
import { ServerSecretStore } from "./ServerSecretStore.ts";
import type { SecretKey } from "./ServerSecretStore.ts";

export const makeServerSecretStore = Effect.fn("makeServerSecretStore")(function* () {
  const sql = yield* SqlClient.SqlClient;

  const findSealed = SqlSchema.findOneOption({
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

  const find = Effect.fn("ServerSecretStore.find")(
    (key: SecretKey) =>
      Effect.map(
        findSealed(key),
        Option.map((row) => row.sealed),
      ),
    Database.failsAs("ServerSecretStore.find"),
  );

  const put = Effect.fn("ServerSecretStore.put")(
    ({ organizationId, resourceId, method }: SecretKey, sealed: Uint8Array) =>
      sql`
        INSERT INTO upstream_server_secrets (organization_id, resource_id, method_key, sealed)
        VALUES (${organizationId}, ${resourceId}, ${method}, ${sealed})
        ON CONFLICT (organization_id, resource_id, method_key) DO UPDATE SET sealed = excluded.sealed
      `.pipe(Effect.asVoid),
    Database.failsAs("ServerSecretStore.put"),
  );

  const remove = Effect.fn("ServerSecretStore.remove")(
    ({ organizationId, resourceId, method }: SecretKey) =>
      sql`
        DELETE FROM upstream_server_secrets
        WHERE organization_id = ${organizationId} AND resource_id = ${resourceId} AND method_key = ${method}
      `.pipe(Effect.asVoid),
    Database.failsAs("ServerSecretStore.remove"),
  );

  return ServerSecretStore.of({ find, put, remove });
});

export const ServerSecretStoreLive = Layer.effect(ServerSecretStore, makeServerSecretStore());
