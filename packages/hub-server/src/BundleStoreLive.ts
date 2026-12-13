import * as Bundle from "@agx-hub/domain/Bundle";
import * as Session from "@agx-hub/domain/Session";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import * as SqlSchema from "effect/sql/SqlSchema";
import * as Database from "./Database.ts";
import { BundleStore } from "./BundleStore.ts";
import type { BundleColumns, BundleKey, NewBundle } from "./BundleStore.ts";

/** An item's columns as SQL builds the item: `{ _tag, resourceId, connection? | bundleId | label }`. */
export const itemJson = (
  resourceColumn: string,
  bundleColumn: string,
  labelColumn: string,
  connectionColumn = "connection_name",
) => `
  CASE WHEN ${resourceColumn} IS NOT NULL
    THEN jsonb_strip_nulls(
      jsonb_build_object('_tag', 'Resource', 'resourceId', ${resourceColumn}, 'connection', ${connectionColumn})
    )
    WHEN ${bundleColumn} IS NOT NULL
    THEN jsonb_build_object('_tag', 'Bundle', 'bundleId', ${bundleColumn})
    ELSE jsonb_build_object('_tag', 'Label', 'label', ${labelColumn})
  END
`;

interface ItemColumns {
  readonly resourceId: string | null;
  readonly connection: string | null;
  readonly bundleId: string | null;
  readonly label: string | null;
}

/** The columns an item is stored in: one of resource (with its connection), bundle or label. */
export const itemColumns = (item: Bundle.Item): ItemColumns =>
  Bundle.Item.match(item, {
    Resource: ({ resourceId, connection }): ItemColumns => ({
      resourceId,
      connection: connection ?? null,
      bundleId: null,
      label: null,
    }),
    Bundle: ({ bundleId }): ItemColumns => ({ resourceId: null, connection: null, bundleId, label: null }),
    Label: ({ label }): ItemColumns => ({ resourceId: null, connection: null, bundleId: null, label }),
  });

const BundleRow = Schema.Struct({
  id: Bundle.BundleId,
  name: Schema.String,
  description: Schema.String,
  owner_user_id: Schema.NullOr(Session.UserId),
  created_at: Schema.DateTimeUtcFromDate,
  updated_at: Schema.DateTimeUtcFromDate,
});

const BundleItemRow = Schema.Struct({
  bundle_id: Bundle.BundleId,
  item: Bundle.Item,
});

/** A bundle item row as inserted; a type alias so it fits `sql.insert`'s record parameter. */
type BundleItemInsert = {
  readonly organization_id: string;
  readonly bundle_id: string;
  readonly position: number;
  readonly resource_id: string | null;
  readonly child_bundle_id: string | null;
  readonly label: string | null;
  readonly connection_name: string | null;
};

const Id = Schema.Struct({ id: Schema.String });
const decodeIds = Schema.decodeUnknownEffect(Schema.Array(Id));

export const makeBundleStore = Effect.fn("makeBundleStore")(function* () {
  const sql = yield* SqlClient.SqlClient;

  const findBundles = SqlSchema.findAll({
    Request: Session.OrganizationId,
    Result: BundleRow,
    execute: (organizationId) => sql`
      SELECT id, name, description, owner_user_id, created_at, updated_at FROM bundles b
      WHERE organization_id = ${organizationId} ORDER BY id
    `,
  });

  const findBundleItems = SqlSchema.findAll({
    Request: Session.OrganizationId,
    Result: BundleItemRow,
    execute: (organizationId) => sql`
      SELECT bundle_id, ${sql.literal(itemJson("resource_id", "child_bundle_id", "label"))} AS item
      FROM bundle_items i
      WHERE organization_id = ${organizationId} ORDER BY bundle_id, position
    `,
  });

  const list = Effect.fn("BundleStore.list")(function* (organizationId: Session.OrganizationId) {
    const [rows, items] = yield* Effect.all([findBundles(organizationId), findBundleItems(organizationId)]);
    return rows.map((row): Bundle.Bundle => ({
      id: row.id,
      name: row.name,
      description: row.description,
      ownerId: row.owner_user_id,
      items: items.filter((item) => item.bundle_id === row.id).map((item) => item.item),
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    }));
  }, Database.failsAs("BundleStore.list"));

  const insert = Effect.fn("BundleStore.insert")(function* (bundle: NewBundle) {
    const inserted = yield* decodeIds(
      yield* sql`
        INSERT INTO bundles (organization_id, id, name, description, owner_user_id)
        VALUES (${bundle.organizationId}, ${bundle.bundleId}, ${bundle.name}, ${bundle.description}, ${bundle.ownerId})
        ON CONFLICT DO NOTHING
        RETURNING id
      `,
    );
    return inserted.length > 0;
  }, Database.failsAs("BundleStore.insert"));

  const update = Effect.fn("BundleStore.update")(function* (bundle: BundleColumns) {
    const updated = yield* decodeIds(
      yield* sql`
        UPDATE bundles SET name = ${bundle.name}, description = ${bundle.description}
        WHERE organization_id = ${bundle.organizationId} AND id = ${bundle.bundleId}
        RETURNING id
      `,
    );
    return updated.length > 0;
  }, Database.failsAs("BundleStore.update"));

  const replaceItems = Effect.fn("BundleStore.replaceItems")(function* ({
    organizationId,
    bundleId,
    items,
  }: BundleKey & { readonly items: ReadonlyArray<Bundle.Item> }) {
    yield* sql`DELETE FROM bundle_items WHERE organization_id = ${organizationId} AND bundle_id = ${bundleId}`;
    const rows = items.map((item, index): BundleItemInsert => {
      const columns = itemColumns(item);
      return {
        organization_id: organizationId,
        bundle_id: bundleId,
        position: index,
        resource_id: columns.resourceId,
        child_bundle_id: columns.bundleId,
        label: columns.label,
        connection_name: columns.connection,
      };
    });
    const [head, ...rest] = rows;
    if (head !== undefined) {
      yield* sql`INSERT INTO bundle_items ${sql.insert([head, ...rest])}`;
    }
  }, Database.failsAs("BundleStore.replaceItems"));

  const remove = Effect.fn("BundleStore.delete")(function* ({ organizationId, bundleId }: BundleKey) {
    const deleted = yield* decodeIds(
      yield* sql`
        DELETE FROM bundles
        WHERE organization_id = ${organizationId} AND id = ${bundleId}
        RETURNING id
      `,
    );
    return deleted.length > 0;
  }, Database.failsAs("BundleStore.delete"));

  return BundleStore.of({ list, insert, update, replaceItems, delete: remove });
});

export const BundleStoreLive = Layer.effect(BundleStore, makeBundleStore());
