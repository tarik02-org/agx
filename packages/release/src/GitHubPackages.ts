import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as GitHubApi from "./GitHubApi.ts";
import * as Responses from "./Responses.ts";
import * as Retention from "./Retention.ts";
import * as UrlPath from "./UrlPath.ts";
import { GitHubClient } from "./GitHubClient.ts";

/** Accounts and their container packages. */

/** A container package: a user's and an organization's live under different paths. */
export interface ContainerPackage {
  readonly owner: string;
  readonly ownerType: "users" | "orgs";
  readonly name: string;
}

const Account = Schema.Struct({ type: Schema.String });
const decodeAccount = HttpClientResponse.schemaBodyJson(Account);
const decodePackageVersions = HttpClientResponse.schemaBodyJson(Schema.Array(Retention.PackageVersion));

/** An account's type: `User` or `Organization`. Fails with `NotFound` when there is no such account. */
export const accountType = Effect.fn("GitHubPackages.accountType")(function* (account: string) {
  const http = yield* GitHubClient;
  const found = yield* http.get(UrlPath.make`/users/${account}`).pipe(
    Effect.flatMap(
      HttpClientResponse.matchStatus({
        "2xx": (success) => decodeAccount(success),
        404: Responses.notFound,
        orElse: Responses.unexpected,
      }),
    ),
  );
  return found.type;
});

const packagePath = (pkg: ContainerPackage) =>
  UrlPath.raw(UrlPath.make`/${pkg.ownerType}/${pkg.owner}/packages/container/${pkg.name}`);

/** Every version of a package, all pages. Fails with `NotFound` when nothing was pushed to it. */
export const listVersions = Effect.fn("GitHubPackages.listVersions")(function* (pkg: ContainerPackage) {
  return yield* GitHubApi.all(UrlPath.make`${packagePath(pkg)}/versions`, { per_page: "100" }, (response) =>
    HttpClientResponse.matchStatus(response, {
      "2xx": (success) => decodePackageVersions(success),
      404: Responses.notFound,
      orElse: Responses.unexpected,
    }),
  );
});

export const deleteVersion = Effect.fn("GitHubPackages.deleteVersion")(function* (pkg: ContainerPackage, id: number) {
  const http = yield* GitHubClient;
  return yield* http.del(UrlPath.make`${packagePath(pkg)}/versions/${id}`).pipe(Effect.flatMap(GitHubApi.ok));
});
