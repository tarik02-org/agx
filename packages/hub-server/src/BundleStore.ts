/**
 * An organization's bundles (`bundles`) and their items in order (`bundle_items`). Deleting a bundle deletes the items
 * and rule targets naming it by cascade; the rules it leaves empty are the caller's to drop (`RuleStore.deleteEmptyIn`).
 */
import type * as Bundle from "@agx-hub/domain/Bundle";
import type * as Session from "@agx-hub/domain/Session";
import * as Context from "effect/Context";
import type * as Effect from "effect/Effect";
import type * as Database from "./Database.ts";

/** One bundle of an organization. */
export interface BundleKey {
  readonly organizationId: Session.OrganizationId;
  readonly bundleId: Bundle.BundleId;
}

/** A bundle's own columns, as inserted. */
export interface NewBundle extends BundleKey {
  readonly name: string;
  readonly description: string;
  readonly ownerId: Session.UserId | null;
}

/** A bundle's own columns, as updated. */
export interface BundleColumns extends BundleKey {
  readonly name: string;
  readonly description: string;
}

type Failure = Database.DatabaseError;

export class BundleStore extends Context.Service<
  BundleStore,
  {
    /** The organization's bundles with their items, by ID. */
    readonly list: (organizationId: Session.OrganizationId) => Effect.Effect<ReadonlyArray<Bundle.Bundle>, Failure>;
    /** Inserts a bundle without items; `false` when its ID is taken. */
    readonly insert: (bundle: NewBundle) => Effect.Effect<boolean, Failure>;
    /** `false` when there is no such bundle. */
    readonly update: (bundle: BundleColumns) => Effect.Effect<boolean, Failure>;
    /** Stores `items` in place of the bundle's items, in order. */
    readonly replaceItems: (
      bundle: BundleKey & { readonly items: ReadonlyArray<Bundle.Item> },
    ) => Effect.Effect<void, Failure>;
    /** `false` when there was no such bundle. */
    readonly delete: (key: BundleKey) => Effect.Effect<boolean, Failure>;
  }
>()("@agx-hub/server/BundleStore") {}
