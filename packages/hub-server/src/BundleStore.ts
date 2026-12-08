import { Bundle, Resource, Session } from "@agx-hub/domain";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import * as SqlSchema from "effect/sql/SqlSchema";
import * as Live from "./Live.ts";
import * as MemberAccess from "./MemberAccess.ts";
import type * as Database from "./Database.ts";

type Failure = Database.Failure;

const BundleRow = Schema.Struct({
  id: Bundle.BundleId,
  name: Schema.String,
  description: Schema.String,
  created_at: Schema.DateTimeUtcFromDate,
  updated_at: Schema.DateTimeUtcFromDate,
});

/** An item's columns as SQL builds the item: `{ _tag, resourceId, connection? | bundleId | tag }`. */
export const itemJson = (
  resourceColumn: string,
  bundleColumn: string,
  tagColumn: string,
  connectionColumn = "connection_name",
) => `
  CASE WHEN ${resourceColumn} IS NOT NULL
    THEN jsonb_strip_nulls(
      jsonb_build_object('_tag', 'Resource', 'resourceId', ${resourceColumn}, 'connection', ${connectionColumn})
    )
    WHEN ${bundleColumn} IS NOT NULL
    THEN jsonb_build_object('_tag', 'Bundle', 'bundleId', ${bundleColumn})
    ELSE jsonb_build_object('_tag', 'Tag', 'tag', ${tagColumn})
  END
`;

const BundleItemRow = Schema.Struct({
  bundle_id: Bundle.BundleId,
  item: Bundle.Item,
});

interface ItemColumns {
  readonly resourceId: string | null;
  readonly connection: string | null;
  readonly bundleId: string | null;
  readonly tag: string | null;
}

export const itemColumns = (item: Bundle.Item): ItemColumns =>
  Bundle.Item.match(item, {
    Resource: ({ resourceId, connection }): ItemColumns => ({
      resourceId,
      connection: connection ?? null,
      bundleId: null,
      tag: null,
    }),
    Bundle: ({ bundleId }): ItemColumns => ({ resourceId: null, connection: null, bundleId, tag: null }),
    Tag: ({ tag }): ItemColumns => ({ resourceId: null, connection: null, bundleId: null, tag }),
  });

/** A bundle item row as inserted; a type alias so it fits `sql.insert`'s record parameter. */
type BundleItemInsert = {
  readonly organization_id: string;
  readonly bundle_id: string;
  readonly position: number;
  readonly resource_id: string | null;
  readonly child_bundle_id: string | null;
  readonly tag: string | null;
  readonly connection_name: string | null;
};

/**
 * The first path, depth-first, by which the bundle graph leads from `start` back to it (starting and ending with
 * `start`); `None` when no cycle runs through it.
 */
export const findCycle = (
  start: Bundle.BundleId,
  graph: ReadonlyMap<Bundle.BundleId, ReadonlyArray<Bundle.Item>>,
): Option.Option<ReadonlyArray<Bundle.BundleId>> => {
  const visited = new Set<Bundle.BundleId>();
  const visit = (
    current: Bundle.BundleId,
    path: ReadonlyArray<Bundle.BundleId>,
  ): Option.Option<ReadonlyArray<Bundle.BundleId>> => {
    for (const item of graph.get(current) ?? []) {
      if (!Bundle.Item.guards.Bundle(item)) {
        continue;
      }
      if (item.bundleId === start) {
        return Option.some([...path, start]);
      }
      if (!visited.has(item.bundleId)) {
        visited.add(item.bundleId);
        const found = visit(item.bundleId, [...path, item.bundleId]);
        if (Option.isSome(found)) {
          return found;
        }
      }
    }
    return Option.none();
  };
  return visit(start, [start]);
};

/** What bundles need of the rules: deleting a bundle drops the rules it left without targets. */
export interface Dependencies {
  readonly dropEmptyRules: (organizationId: Session.OrganizationId) => Effect.Effect<void, Failure>;
}

/** An organization's bundles; only owners and admins change them. */
export const make = Effect.fn("BundleStore.make")(function* ({ dropEmptyRules }: Dependencies) {
  const sql = yield* SqlClient.SqlClient;

  const findBundles = SqlSchema.findAll({
    Request: Session.OrganizationId,
    Result: BundleRow,
    execute: (organizationId) => sql`
      SELECT id, name, description, created_at, updated_at FROM ${sql.literal(Live.bundles)} b
      WHERE organization_id = ${organizationId} ORDER BY id
    `,
  });

  const findBundleItems = SqlSchema.findAll({
    Request: Session.OrganizationId,
    Result: BundleItemRow,
    execute: (organizationId) => sql`
      SELECT bundle_id, ${sql.literal(itemJson("resource_id", "child_bundle_id", "tag"))} AS item
      FROM ${sql.literal(Live.bundleItems)} i
      WHERE organization_id = ${organizationId} ORDER BY bundle_id, position
    `,
  });

  const listBundles = Effect.fn("Configuration.listBundles")(function* (organizationId: Session.OrganizationId) {
    const [rows, items] = yield* Effect.all([findBundles(organizationId), findBundleItems(organizationId)]);
    return rows.map((row): Bundle.Bundle => ({
      id: row.id,
      name: row.name,
      description: row.description,
      items: items.filter((item) => item.bundle_id === row.id).map((item) => item.item),
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    }));
  });

  const getBundle = Effect.fn("Configuration.getBundle")(function* (
    organizationId: Session.OrganizationId,
    bundleId: Bundle.BundleId,
  ) {
    const found = (yield* listBundles(organizationId)).find((bundle) => bundle.id === bundleId);
    if (found === undefined) {
      return yield* new Bundle.BundleNotFound({ bundleId });
    }
    return found;
  });

  /**
   * Checks that every item exists and that the items close no cycle through `bundleId`, then stores them. Items naming
   * a deleted resource or bundle stay, before the new ones, so restoring it would find the bundle as it was.
   */
  const writeItems = Effect.fn("Configuration.writeItems")(function* (
    organizationId: Session.OrganizationId,
    bundleId: Bundle.BundleId,
    items: ReadonlyArray<Bundle.Item>,
  ) {
    const [bundles, resourceRows] = yield* Effect.all([
      listBundles(organizationId),
      sql<{ id: string }>`
        SELECT id FROM ${sql.literal(Live.resources)} r WHERE organization_id = ${organizationId} AND owner_user_id IS NULL
      `,
    ]);
    const resources = new Set(resourceRows.map((row) => row.id));
    const graph = new Map<Bundle.BundleId, ReadonlyArray<Bundle.Item>>(
      bundles.map((bundle) => [bundle.id, bundle.items] as const),
    );
    graph.set(bundleId, items);
    for (const item of items) {
      yield* Bundle.Item.match(item, {
        Resource: ({ resourceId }) =>
          resources.has(resourceId) ? Effect.void : Effect.fail(new Resource.ResourceNotFound({ resourceId })),
        Bundle: ({ bundleId }) =>
          graph.has(bundleId) ? Effect.void : Effect.fail(new Bundle.BundleNotFound({ bundleId })),
        Tag: () => Effect.void,
      });
    }
    const cycle = findCycle(bundleId, graph);
    if (Option.isSome(cycle)) {
      return yield* new Bundle.BundleCycle({ path: cycle.value });
    }
    const [bundle] = yield* sql<{ key: string }>`
      SELECT key::text FROM ${sql.literal(Live.bundles)} b WHERE organization_id = ${organizationId} AND id = ${bundleId}
    `;
    if (bundle === undefined) {
      return yield* Effect.die(`Bundle ${bundleId} vanished while its items were written`);
    }
    yield* sql`
      DELETE FROM bundle_items
      WHERE bundle_key = ${bundle.key} AND position IN (
        SELECT position FROM ${sql.literal(Live.bundleItems)} live WHERE live.bundle_key = ${bundle.key}
      )
    `;
    const [next] = yield* sql<{ position: number }>`
      SELECT coalesce(max(position) + 1, 0)::int AS position FROM bundle_items /* deleted rows too */
      WHERE bundle_key = ${bundle.key}
    `;
    const first = next?.position ?? 0;
    const rows = items.map((item, index): BundleItemInsert => {
      const columns = itemColumns(item);
      return {
        organization_id: organizationId,
        bundle_id: bundleId,
        position: first + index,
        resource_id: columns.resourceId,
        child_bundle_id: columns.bundleId,
        tag: columns.tag,
        connection_name: columns.connection,
      };
    });
    const [head, ...rest] = rows;
    if (head !== undefined) {
      yield* sql`INSERT INTO bundle_items ${sql.insert([head, ...rest])}`;
    }
  });

  const createBundle = Effect.fn("Configuration.createBundle")(function* (
    membership: Session.Membership,
    request: Bundle.CreateBundle,
  ) {
    yield* MemberAccess.requireManager({ membership }, "Only owners and admins change bundles");
    const organizationId = membership.id;
    yield* sql.withTransaction(
      Effect.gen(function* () {
        const inserted = yield* sql<{ id: string }>`
          INSERT INTO bundles (organization_id, id, name, description)
          VALUES (${organizationId}, ${request.id}, ${request.name}, ${request.description})
          ON CONFLICT DO NOTHING
          RETURNING id
        `;
        if (inserted.length === 0) {
          return yield* new Bundle.BundleIdTaken({ bundleId: request.id });
        }
        yield* writeItems(organizationId, request.id, request.items);
      }),
    );
    return yield* getBundle(organizationId, request.id).pipe(Effect.orDie);
  });

  const updateBundle = Effect.fn("Configuration.updateBundle")(function* (
    membership: Session.Membership,
    bundleId: Bundle.BundleId,
    request: Bundle.UpdateBundle,
  ) {
    yield* MemberAccess.requireManager({ membership }, "Only owners and admins change bundles");
    const organizationId = membership.id;
    yield* sql.withTransaction(
      Effect.gen(function* () {
        const updated = yield* sql<{ id: string }>`
          UPDATE bundles SET name = ${request.name}, description = ${request.description}
          WHERE organization_id = ${organizationId} AND id = ${bundleId} AND deleted_at IS NULL
          RETURNING id
        `;
        if (updated.length === 0) {
          return yield* new Bundle.BundleNotFound({ bundleId });
        }
        yield* writeItems(organizationId, bundleId, request.items);
      }),
    );
    return yield* getBundle(organizationId, bundleId);
  });

  const removeBundle = Effect.fn("Configuration.removeBundle")(function* (
    membership: Session.Membership,
    bundleId: Bundle.BundleId,
  ) {
    yield* MemberAccess.requireManager({ membership }, "Only owners and admins change bundles");
    const organizationId = membership.id;
    const deleted = yield* sql.withTransaction(
      Effect.tap(
        sql<{ id: string }>`
          UPDATE bundles SET deleted_at = now()
          WHERE organization_id = ${organizationId} AND id = ${bundleId} AND deleted_at IS NULL
          RETURNING id
        `,
        () => dropEmptyRules(organizationId),
      ),
    );
    if (deleted.length === 0) {
      return yield* new Bundle.BundleNotFound({ bundleId });
    }
  });

  return { listBundles, getBundle, createBundle, updateBundle, removeBundle };
});
