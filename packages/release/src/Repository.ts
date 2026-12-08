import * as Config from "effect/Config";
import * as Schema from "effect/Schema";

/** The GitHub repository the workflows run in. */
export interface Repository {
  readonly owner: string;
  readonly name: string;
}

const OwnerAndName = Schema.String.check(Schema.isPattern(/^[^/]+\/[^/]+$/));

/** `GITHUB_REPOSITORY` (`owner/name`), which Actions sets in every job. */
export const config: Config.Config<Repository> = Config.schema(OwnerAndName, "GITHUB_REPOSITORY").pipe(
  Config.map((value) => {
    const [owner = "", name = ""] = value.split("/");
    return { owner, name };
  }),
);

/** The token the workflows have: `GH_TOKEN`, as `gh` reads it. */
export const token = Config.Redacted("GH_TOKEN");

export const fullName = (repository: Repository): string => `${repository.owner}/${repository.name}`;

/** The registry the hub's image is pushed to. */
export const registry = "ghcr.io";

/**
 * The hub's image under the repository's owner, `<owner>/agx-hub`: the name it had before it moved into this
 * repository, which deployments pull. Registries take lowercase names only.
 */
export const imagePath = (repository: Repository): string => `${repository.owner}/agx-hub`.toLowerCase();

/** The package the image is on GitHub, under the owner. */
export const imagePackage = "agx-hub";

export const imageName = (repository: Repository): string => `${registry}/${imagePath(repository)}`;
