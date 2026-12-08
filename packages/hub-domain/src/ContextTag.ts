import * as Schema from "effect/Schema";
import type * as Harness from "./Harness.ts";
import * as Resource from "./Resource.ts";

/**
 * A label on a connection's context, which a rule's `tags` condition matches. A context carries the tags agx hub
 * derives (`harness:<name>`, `harness-name:<name>`, `machine:<name>`, each of the machine's own tags as is), the tags
 * of the harness credential it authenticated with (an API token or OAuth grant: `ci`), and the tags the client sends
 * (with `set_context`, or per request in a header or `_meta`: `project:foo`). Written like resource tags.
 */
export const ContextTag = Resource.Tag;
export type ContextTag = Resource.Tag;

export const ContextTags = Resource.Tags;

/** Where a context tag comes from. */
export const Source = Schema.Literals(["harness", "machine", "credential", "client"]);
export type Source = typeof Source.Type;

/**
 * A context tag agx hub has seen, which pickers suggest: harnesses it knows or saw (`harness`), machine names and tags
 * (`machine`), API token and OAuth grant tags (`credential`), and tags clients sent (`client`). The signed-in user's,
 * and for owners and admins every member's.
 */
export const KnownTag = Schema.Struct({ tag: ContextTag, source: Source });
export interface KnownTag extends Schema.Schema.Type<typeof KnownTag> {}

/** The `_meta` key a client sends context tags under, per request: a list of tags. */
export const metaKey = "agx-hub/tags";

const isTag = Schema.is(Resource.Tag);

/** The tag naming a harness: `harness:codex`. */
export const harness = (name: Harness.HarnessName): ContextTag => `harness:${name}`;

/**
 * The tags a machine gives a context: `machine:<name>` (its name as a tag, so `Work Laptop` is `machine:work-laptop`)
 * and each of its own tags.
 */
export const ofMachine = (machine: {
  readonly name: string;
  readonly tags: ReadonlyArray<string>;
}): ReadonlyArray<ContextTag> => {
  const named = Resource.tagOf(`machine:${machine.name}`);
  return [...new Set([...(isTag(named) && named !== "machine:" ? [named] : []), ...machine.tags])];
};

/**
 * The tag naming the harness definition a launcher started (`x-agx-harness-name`): `harness-name:codex-lb`, beside
 * `harness:codex`.
 */
export const harnessName = (name: Harness.HarnessName): ContextTag => `harness-name:${name}`;

/**
 * The keys of the tags agx hub derives itself (`harness:<name>`, `harness-name:<name>`, `machine:<name>`), which no one
 * else may claim.
 */
export const reservedKeys: ReadonlyArray<string> = ["harness", "harness-name", "machine"];

/**
 * `tags` without those under agx hub's own keys: a harness or credential that sent `machine:build-server` would match
 * rules meant for another machine.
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
