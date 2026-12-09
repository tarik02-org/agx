import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as GitHubPackages from "./GitHubPackages.ts";
import * as Repository from "./Repository.ts";

/** The hub's image as a GitHub container package under the repository's owner. */

/** The hub's image has no package yet: nothing was pushed. */
export class PackageNotFound extends Schema.TaggedError<PackageNotFound>()("PackageNotFound", {
  package: Schema.String,
}) {
  override get message(): string {
    return `${this.package} has not been pushed yet`;
  }
}

/** The image's package, under `orgs/` or `users/` as its owner is an organization or a user. */
export const find = Effect.fn("ImagePackage.find")(function* (repository: Repository.Repository) {
  const type = yield* GitHubPackages.accountType(repository.owner);
  return {
    owner: repository.owner,
    ownerType: type === "Organization" ? "orgs" : "users",
    name: Repository.imagePackage,
  } satisfies GitHubPackages.ContainerPackage;
});

/**
 * The image's package and every version of it, all pages. `PackageNotFound` when nothing was pushed: GitHub answers
 * 404 for a package that is not there.
 */
export const versions = Effect.fn("ImagePackage.versions")(function* (repository: Repository.Repository) {
  const listed = Effect.gen(function* () {
    const pkg = yield* find(repository);
    return { pkg, versions: yield* GitHubPackages.listVersions(pkg) };
  });
  return yield* listed.pipe(
    Effect.catchTag("NotFound", () => Effect.fail(new PackageNotFound({ package: Repository.imageName(repository) }))),
  );
});
