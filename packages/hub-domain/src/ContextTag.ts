import * as Schema from "effect/Schema";
import type * as Harness from "./Harness.ts";
import * as Resource from "./Resource.ts";

/**
 * A label on a session's context, which a rule's `tags` condition matches. A context carries the tags agx hub
 * derives (`harness:<name>`, `harness-def:<definition>`, `client:<slug>`), the client's own tags (`work`, `ci`), and
 * the tags the request sends (with `hub_set_context`, or per request in a header or `_meta`: `project:foo`). Written
 * like resource tags.
 */
export const ContextTag = Resource.Tag;
export type ContextTag = Resource.Tag;

export const ContextTags = Resource.Tags;

/** Where a context tag comes from. */
export const Source = Schema.Literals(["harness", "client", "request"]);
export type Source = typeof Source.Type;

/**
 * A context tag agx hub has seen, which pickers suggest: harnesses it knows or saw (`harness`), clients' slugs and
 * tags (`client`), and tags requests sent (`request`). The signed-in user's, and for owners and admins every
 * member's.
 */
export const KnownTag = Schema.Struct({ tag: ContextTag, source: Source });
export interface KnownTag extends Schema.Schema.Type<typeof KnownTag> {}

/** The `_meta` key a client sends context tags under, per request: a list of tags. */
export const metaKey = "agx-hub/tags";

const isTag = Schema.is(Resource.Tag);

/** The tag naming a harness: `harness:codex`. */
export const harness = (name: Harness.HarnessName): ContextTag => `harness:${name}`;

/** The tag naming a client by its slug: `client:work-laptop`. */
export const client = (slug: string): ContextTag => `client:${slug}`;

/** The tags a client gives a context: `client:<slug>` and each of its own tags, but none under agx hub's keys. */
export const ofClient = (of: {
  readonly slug: string;
  readonly tags: ReadonlyArray<string>;
}): ReadonlyArray<ContextTag> => [...new Set([client(of.slug), ...withoutReserved(of.tags)])];

/**
 * The tag naming the harness definition a launcher started (`X-Agx-Harness-Definition`): `harness-def:codex-lb`, beside
 * `harness:codex`.
 */
export const harnessDefinition = (name: Harness.HarnessName): ContextTag => `harness-def:${name}`;

/**
 * The keys of the tags agx hub derives itself (`harness:<name>`, `harness-def:<definition>`, `client:<slug>`), which no one
 * else may claim.
 */
export const reservedKeys: ReadonlyArray<string> = ["harness", "harness-def", "client"];

/**
 * `tags` without those under agx hub's own keys: a client or request that sent `client:build-server` would match
 * rules meant for another client.
 */
export const withoutReserved = (tags: ReadonlyArray<string>): ReadonlyArray<string> =>
  tags.filter((tag) => !reservedKeys.includes(keyOf(tag)));

/** The tags of a context, each once, sorted. */
export const union = (...lists: ReadonlyArray<ReadonlyArray<string>>): ReadonlyArray<ContextTag> =>
  [...new Set(lists.flat())].filter(isTag).toSorted();

/**
 * The group a tag belongs to in a rule's `tags` condition: its key, the part before the first `:` (`harness` for
 * `harness:codex`), or `""` for a tag without one (`work`).
 */
export const keyOf = (tag: string): string => {
  const colon = tag.indexOf(":");
  return colon === -1 ? "" : tag.slice(0, colon);
};

/** A condition's tags by key, in the order keys first appear. */
export const groups = (
  tags: ReadonlyArray<string>,
): ReadonlyArray<{ readonly key: string; readonly tags: ReadonlyArray<string> }> => {
  const byKey = new Map<string, Array<string>>();
  for (const tag of tags) {
    const key = keyOf(tag);
    byKey.set(key, [...(byKey.get(key) ?? []), tag]);
  }
  return [...byKey].map(([key, grouped]) => ({ key, tags: grouped }));
};
