import { describe, expect, it } from "@effect/vitest";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as GitHubPackages from "../src/GitHubPackages.ts";
import * as ImagePackage from "../src/ImagePackage.ts";
import * as Responses from "../src/Responses.ts";
import { PublishingLive } from "../src/runtime.ts";
import { CurrentRepository } from "../src/CurrentRepository.ts";

const api = "https://api.github.test";

const versionJson = (id: number) => ({
  id,
  name: `sha256:${id}`,
  created_at: "2026-01-01T00:00:00Z",
  metadata: { container: { tags: [`pr-${id}`] } },
});

/**
 * GitHub's API as far as the client goes: `routes` answers by method and URL, anything else is a 404. Every request
 * is recorded as `METHOD url`.
 */
const gitHubOver = (routes: Record<string, () => Response>) => {
  const requests: Array<string> = [];
  const client = HttpClient.make((request, url) =>
    Effect.sync(() => {
      const key = `${request.method} ${url.href}`;
      requests.push(key);
      const route = routes[key];
      return HttpClientResponse.fromWeb(request, route === undefined ? new Response(null, { status: 404 }) : route());
    }),
  );
  const layer = PublishingLive.pipe(
    Layer.provide(Layer.succeed(HttpClient.HttpClient, client)),
    Layer.provide(
      ConfigProvider.layer(
        ConfigProvider.fromUnknown({ GITHUB_REPOSITORY: "acme/widget", GH_TOKEN: "token", GITHUB_API_URL: api }),
      ),
    ),
  );
  return { requests, layer };
};

const owner = (type: string) => () => Response.json({ type });

describe("GitHub", () => {
  it.effect("reads every page of an organization's package versions", () => {
    const versions = `${api}/orgs/acme/packages/container/agx-hub/versions`;
    const { requests, layer } = gitHubOver({
      [`GET ${api}/users/acme`]: owner("Organization"),
      [`GET ${versions}?per_page=100`]: () =>
        Response.json([versionJson(1), versionJson(2)], {
          headers: {
            link: `<${versions}?per_page=100&page=2>; rel="next", <${versions}?per_page=100&page=2>; rel="last"`,
          },
        }),
      [`GET ${versions}?per_page=100&page=2`]: () =>
        Response.json([versionJson(3)], {
          headers: {
            link: `<${versions}?per_page=100&page=1>; rel="prev", <${versions}?per_page=100&page=1>; rel="first"`,
          },
        }),
    });
    return Effect.gen(function* () {
      const repository = yield* CurrentRepository;
      const found = (yield* ImagePackage.versions(repository)).versions;
      expect(found.map((each) => each.id)).toEqual([1, 2, 3]);
      expect(requests).toEqual([
        `GET ${api}/users/acme`,
        `GET ${versions}?per_page=100`,
        `GET ${versions}?per_page=100&page=2`,
      ]);
    }).pipe(Effect.provide(layer));
  });

  it.effect("deletes a user's package version under the user's path", () => {
    const { requests, layer } = gitHubOver({
      [`GET ${api}/users/acme`]: owner("User"),
      [`DELETE ${api}/users/acme/packages/container/agx-hub/versions/7`]: () => new Response(null, { status: 204 }),
    });
    return Effect.gen(function* () {
      const pkg = yield* ImagePackage.find(yield* CurrentRepository);
      yield* GitHubPackages.deleteVersion(pkg, 7);
      expect(requests.at(-1)).toEqual(`DELETE ${api}/users/acme/packages/container/agx-hub/versions/7`);
    }).pipe(Effect.provide(layer));
  });

  it.effect("tells a package not pushed yet from a failure", () => {
    const { layer } = gitHubOver({ [`GET ${api}/users/acme`]: owner("Organization") });
    return Effect.gen(function* () {
      const repository = yield* CurrentRepository;
      const error = yield* Effect.flip(ImagePackage.versions(repository));
      expect(error).toBeInstanceOf(ImagePackage.PackageNotFound);
      const pkg = yield* ImagePackage.find(repository);
      const failed = yield* Effect.flip(
        GitHubPackages.deleteVersion(pkg, 7).pipe(Effect.catchTag("HttpClientError", Effect.die)),
      );
      expect(failed).toBeInstanceOf(Responses.UnexpectedStatus);
      expect(failed.status).toEqual(404);
    }).pipe(Effect.provide(layer));
  });
});
