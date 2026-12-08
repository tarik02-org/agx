import * as Config from "effect/Config";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as Repository from "./Repository.ts";

/** A version of a container package: one manifest, by digest, with the tags pointing at it (none for a child). */
export const PackageVersion = Schema.Struct({
  id: Schema.Int,
  /** The manifest's digest, `sha256:…`. */
  name: Schema.String,
  created_at: Schema.DateTimeUtcFromString,
  metadata: Schema.Struct({
    container: Schema.Struct({ tags: Schema.Array(Schema.String) }),
  }),
});
export type PackageVersion = typeof PackageVersion.Type;

/** A GitHub REST API request failed: unreachable, a status other than 2xx, or a body that does not decode. */
export class GitHubError extends Schema.TaggedError<GitHubError>()("GitHubError", {
  request: Schema.String,
  status: Schema.optional(Schema.Finite),
  description: Schema.String,
  cause: Schema.Defect(),
}) {
  override get message(): string {
    const status = this.status === undefined ? "" : ` (HTTP ${this.status})`;
    return `GitHub ${this.request} failed${status}: ${this.description}`;
  }
}

/** The repository's image has no package yet: nothing was pushed. */
export class PackageNotFound extends Schema.TaggedError<PackageNotFound>()("PackageNotFound", {
  package: Schema.String,
}) {
  override get message(): string {
    return `${this.package} has not been pushed yet`;
  }
}

/** The repository's container package and pull requests, through GitHub's REST API. */
export class GitHub extends Context.Service<
  GitHub,
  {
    /** Every version of the repository's image, all pages. */
    readonly packageVersions: Effect.Effect<ReadonlyArray<PackageVersion>, GitHubError | PackageNotFound>;
    readonly deletePackageVersion: (id: number) => Effect.Effect<void, GitHubError>;
    /** The numbers of the repository's open pull requests. */
    readonly openPullRequests: Effect.Effect<ReadonlyArray<number>, GitHubError>;
  }
>()("agx-release/GitHub") {}

const Owner = Schema.Struct({ type: Schema.String });
const PullRequests = Schema.Array(Schema.Struct({ number: Schema.Int }));
const PackageVersions = Schema.Array(PackageVersion);

const describe = (request: HttpClientRequest.HttpClientRequest) => `${request.method} ${request.url}`;

const decode =
  <A, I>(request: HttpClientRequest.HttpClientRequest, schema: Schema.Codec<A, I>) =>
  (response: HttpClientResponse.HttpClientResponse) =>
    HttpClientResponse.schemaBodyJson(schema)(response).pipe(
      Effect.mapError((cause) => new GitHubError({ request: describe(request), description: cause.message, cause })),
    );

export const make = Effect.fn("GitHub.make")(function* () {
  const repository = yield* Repository.config;
  const token = yield* Repository.token;
  const apiUrl = yield* Config.String("GITHUB_API_URL").pipe(Config.withDefault("https://api.github.com"));
  const http = (yield* HttpClient.HttpClient).pipe(
    HttpClient.mapRequest((request) =>
      request.pipe(
        HttpClientRequest.bearerToken(token),
        HttpClientRequest.setHeaders({
          accept: "application/vnd.github+json",
          "x-github-api-version": "2022-11-28",
          "user-agent": "agx-hub-ci",
        }),
      ),
    ),
  );
  const url = (path: string) => `${apiUrl}/${path}`;

  /** Sends the request and succeeds with a 2xx response; any other status fails with the body as description. */
  const send = (request: HttpClientRequest.HttpClientRequest) =>
    http.execute(request).pipe(
      Effect.mapError((cause) => new GitHubError({ request: describe(request), description: cause.message, cause })),
      Effect.filterOrElse(
        (response) => response.status >= 200 && response.status < 300,
        (response) =>
          response.text.pipe(
            Effect.orElseSucceed(() => ""),
            Effect.flatMap((body) =>
              Effect.fail(
                new GitHubError({
                  request: describe(request),
                  status: response.status,
                  description: body,
                  cause: undefined,
                }),
              ),
            ),
          ),
      ),
    );

  /** Every page of a list, following each response's `Link: <…>; rel="next"`. */
  const getAll = Effect.fnUntraced(function* <A, I>(path: string, schema: Schema.Codec<ReadonlyArray<A>, I>) {
    const items: Array<A> = [];
    let next = Option.some(url(path));
    while (Option.isSome(next)) {
      const request = HttpClientRequest.get(next.value);
      const response = yield* send(request);
      items.push(...(yield* decode(request, schema)(response)));
      next = Option.map(HttpClientResponse.link(response, "next"), (link) => link.href);
    }
    return items;
  });

  // A user's packages and an organization's live under different paths.
  const packagePath = yield* Effect.cached(
    Effect.gen(function* () {
      const request = HttpClientRequest.get(url(`users/${repository.owner}`));
      const owner = yield* send(request).pipe(Effect.flatMap(decode(request, Owner)));
      const scope = owner.type === "Organization" ? "orgs" : "users";
      return `${scope}/${repository.owner}/packages/container/${encodeURIComponent(repository.name)}`;
    }),
  );

  const packageVersions = packagePath.pipe(
    Effect.flatMap((path) => getAll(`${path}/versions?per_page=100`, PackageVersions)),
    Effect.catchIf(
      (error) => error.status === 404,
      () => Effect.fail(new PackageNotFound({ package: `ghcr.io/${Repository.imageName(repository)}` })),
    ),
  );

  const deletePackageVersion = (id: number) =>
    packagePath.pipe(
      Effect.flatMap((path) => send(HttpClientRequest.delete(url(`${path}/versions/${id}`)))),
      Effect.asVoid,
    );

  const openPullRequests = getAll(
    `repos/${repository.owner}/${repository.name}/pulls?state=open&per_page=100`,
    PullRequests,
  ).pipe(Effect.map((pulls) => pulls.map((pull) => pull.number)));

  return GitHub.of({ packageVersions, deletePackageVersion, openPullRequests });
});

export const layer = Layer.effect(GitHub, make());
