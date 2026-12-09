import * as Context from "effect/Context";
import type * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

/** Reading a manifest from the registry failed: no pull token, or a manifest that cannot be read. */
export class RegistryError extends Schema.TaggedError<RegistryError>()("RegistryError", {
  reference: Schema.String,
  description: Schema.String,
  cause: Schema.Defect(),
}) {
  override get message(): string {
    return `Cannot read ${this.reference}: ${this.description}`;
  }
}

/** The hub's image on ghcr.io, through the registry's (OCI distribution) API. */
export class Registry extends Context.Service<
  Registry,
  {
    /**
     * The digests of the manifests an index lists (its platform images and attestations), none for a single
     * image's manifest.
     */
    readonly childDigests: (digest: string) => Effect.Effect<ReadonlyArray<string>, RegistryError>;
  }
>()("agx-release/Registry") {}
