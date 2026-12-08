import * as Schema from "effect/Schema";
import * as Resource from "./Resource.ts";

export const BundleId = Resource.Slug.pipe(Schema.brand("BundleId"));
export type BundleId = typeof BundleId.Type;

/**
 * What a bundle includes and a rule adds or removes: one resource, a bundle with everything in it, or a tag. A
 * resource item may name which of the user's connections an MCP server is used with (`connection`); without one it is
 * the `default` one, and a removal without one removes every connection of the server.
 */
export const Item = Schema.TaggedUnion({
  Resource: { resourceId: Resource.ResourceId, connection: Schema.optionalKey(Resource.ConnectionName) },
  Bundle: { bundleId: BundleId },
  /** Every resource with the tag, whenever the rule applies: resources tagged later are included. */
  Tag: { tag: Resource.Tag },
});
export type Item = typeof Item.Type;

/** A named selection of resources, which may include other bundles. */
export const Bundle = Schema.Struct({
  id: BundleId,
  name: Schema.String,
  description: Schema.String,
  items: Schema.Array(Item),
  createdAt: Schema.DateTimeUtcFromString,
  updatedAt: Schema.DateTimeUtcFromString,
});
export interface Bundle extends Schema.Schema.Type<typeof Bundle> {}

export const CreateBundle = Schema.Struct({
  id: BundleId,
  name: Resource.DisplayName,
  description: Resource.Description,
  items: Schema.Array(Item).check(Schema.isMaxLength(500)),
});
export interface CreateBundle extends Schema.Schema.Type<typeof CreateBundle> {}

export const UpdateBundle = Schema.Struct({
  name: Resource.DisplayName,
  description: Resource.Description,
  items: Schema.Array(Item).check(Schema.isMaxLength(500)),
});
export interface UpdateBundle extends Schema.Schema.Type<typeof UpdateBundle> {}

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
