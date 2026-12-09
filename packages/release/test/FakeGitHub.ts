import * as ConfigProvider from "effect/ConfigProvider";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Match from "effect/Match";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import { GitHubLive } from "../src/GitHubLive.ts";
import { RegistryLive } from "../src/RegistryLive.ts";

export const api = "https://api.github.test";

export interface Recorded {
  readonly key: string;
  readonly body: string;
}

/**
 * GitHub's API and ghcr.io as far as the release tool goes: `routes` answers by `METHOD url`, anything else is a
 * 404. Every request is recorded, with its body as text.
 */
export const over = (routes: Record<string, (body: string) => Response>) => {
  const requests: Array<Recorded> = [];
  const client = HttpClient.make((request, url) =>
    Effect.sync(() => {
      const key = `${request.method} ${url.href}`;
      const body = Match.value(request.body).pipe(
        Match.tag("Uint8Array", (each) => new TextDecoder().decode(each.body)),
        Match.orElse(() => ""),
      );
      requests.push({ key, body });
      const route = routes[key];
      return HttpClientResponse.fromWeb(
        request,
        route === undefined ? new Response(null, { status: 404 }) : route(body),
      );
    }),
  );
  const layer = Layer.mergeAll(GitHubLive, RegistryLive).pipe(
    Layer.provide(Layer.succeed(HttpClient.HttpClient, client)),
    Layer.provide(
      ConfigProvider.layer(
        ConfigProvider.fromUnknown({ GITHUB_REPOSITORY: "acme/agx", GH_TOKEN: "token", GITHUB_API_URL: api }),
      ),
    ),
  );
  return { requests, keys: () => requests.map((each) => each.key), layer };
};

export const release = (id: number, tag: string, options: { draft?: boolean; assets?: Array<string> } = {}) => ({
  id,
  tag_name: tag,
  created_at: `2026-12-0${(id % 9) + 1}T00:00:00Z`,
  draft: options.draft ?? false,
  prerelease: !tag.startsWith("v"),
  upload_url: `https://uploads.github.test/repos/acme/agx/releases/${id}/assets{?name,label}`,
  html_url: `https://github.com/acme/agx/releases/tag/${tag}`,
  assets: (options.assets ?? []).map((name, index) => ({ id: id * 100 + index, name })),
});

export const noContent = (): Response => new Response(null, { status: 204 });
