import * as Schema from "effect/Schema";
import * as Resource from "./Resource.ts";
import * as Session from "./Session.ts";

export const BundleId = Resource.Slug.pipe(Schema.brand("BundleId"));
export type BundleId = typeof BundleId.Type;

/**
 * What a bundle includes and a rule adds or removes: one resource, a bundle with everything in it, or a resource label.
 * A resource item may name which of the user's connections an MCP server is used with (`connection`); without one it
 * is the `default` one, and a removal without one removes every connection of the server.
 */
export const Item = Schema.TaggedUnion({
  Resource: { resourceId: Resource.ResourceId, connection: Schema.optionalKey(Resource.ConnectionName) },
  Bundle: { bundleId: BundleId },
  /** Every resource with the label, whenever the rule applies: resources labeled later are included. */
  Label: { label: Resource.Label },
});
export type Item = typeof Item.Type;

/** A named selection of resources, which may include other bundles. `ownerId` is set on a personal bundle. */
export const Bundle = Schema.Struct({
  id: BundleId,
  name: Schema.String,
  description: Schema.String,
  ownerId: Schema.NullOr(Session.UserId),
  items: Schema.Array(Item),
  createdAt: Schema.DateTimeUtcFromString,
  updatedAt: Schema.DateTimeUtcFromString,
});
export type Bundle = typeof Bundle.Type;

export const CreateBundle = Schema.Struct({
  id: BundleId,
  name: Resource.DisplayName,
  description: Resource.Description,
  items: Schema.Array(Item).check(Schema.isMaxLength(500)),
  /** A bundle for the creator only (may include personal resources). Absent means the organization's. */
  personal: Schema.optionalKey(Schema.Boolean),
});
export type CreateBundle = typeof CreateBundle.Type;

export const UpdateBundle = Schema.Struct({
  name: Resource.DisplayName,
  description: Resource.Description,
  items: Schema.Array(Item).check(Schema.isMaxLength(500)),
});
export type UpdateBundle = typeof UpdateBundle.Type;

export class BundleNotFound extends Schema.TaggedError<BundleNotFound>()(
  "BundleNotFound",
  { bundleId: Schema.String },
  { httpApiStatus: 404 },
) {}

export class BundleIdTaken extends Schema.TaggedError<BundleIdTaken>()(
  "BundleIdTaken",
  { bundleId: Schema.String },
  { httpApiStatus: 409 },
) {}

/** The bundle would include itself, through `path` (which starts and ends with the same bundle). */
export class BundleCycle extends Schema.TaggedError<BundleCycle>()(
  "BundleCycle",
  { path: Schema.Array(Schema.String) },
  { httpApiStatus: 409 },
) {
  override get message(): string {
    return `Bundles may not include themselves: ${this.path.join(" → ")}`;
  }
}
