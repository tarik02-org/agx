import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import type * as Schema from "effect/Schema";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import type * as Repository from "./Repository.ts";
import * as Responses from "./Responses.ts";
import * as UrlPath from "./UrlPath.ts";
import { GitHubClient } from "./GitHubClient.ts";

/** What the operations on GitHub's REST API share: the repository's path, and reading every page of a list. */

/** `/repos/<owner>/<name>`, for a path under the repository: `UrlPath.make\`${repositoryPath(repository)}/pulls\``. */
export const repositoryPath = (repository: Repository.Repository): UrlPath.Part =>
  UrlPath.raw(UrlPath.make`/repos/${repository.owner}/${repository.name}`);

/** A response's body as `schema`, for a 2xx; any other status is unexpected. */
export const json = <A, I, RD>(schema: Schema.Codec<A, I, RD>) => {
  const decode = HttpClientResponse.schemaBodyJson(schema);
  return (response: HttpClientResponse.HttpClientResponse) =>
    HttpClientResponse.matchStatus(response, { "2xx": (success) => decode(success), orElse: Responses.unexpected });
};

/** Succeeds for a 2xx; any other status is unexpected. */
export const ok = (response: HttpClientResponse.HttpClientResponse) =>
  HttpClientResponse.matchStatus(response, { "2xx": () => Effect.void, orElse: Responses.unexpected });

/** The page `Link: <…?page=N>; rel="next"` names, if any. GitHub's lists this tool reads number their pages. */
const nextPage = (response: HttpClientResponse.HttpClientResponse) =>
  HttpClientResponse.link(response, "next").pipe(
    Option.flatMap((link) => Option.fromNullishOr(new URL(link.href).searchParams.get("page"))),
  );

/** Every page of the list at `path`, each decoded by `decode` (which also says what a status means). */
export const all = Effect.fnUntraced(function* <A, E, R>(
  path: string,
  urlParams: Record<string, string>,
  decode: (response: HttpClientResponse.HttpClientResponse) => Effect.Effect<ReadonlyArray<A>, E, R>,
) {
  const http = yield* GitHubClient;
  const items: Array<A> = [];
  let page = Option.none<string>();
  do {
    const response = yield* http.get(path, {
      urlParams: Option.match(page, { onNone: () => urlParams, onSome: (next) => ({ ...urlParams, page: next }) }),
    });
    items.push(...(yield* decode(response)));
    page = nextPage(response);
  } while (Option.isSome(page));
  return items;
});
