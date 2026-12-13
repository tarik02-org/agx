import * as Schema from "effect/Schema";
import type * as Harness from "./Harness.ts";
import * as Resource from "./Resource.ts";

/**
 * A runtime signal on a session's context, which a rule or named context's `signals` condition matches. A session
 * carries signals agx hub derives (`harness:<name>`, `harness-def:<definition>`, `client:<slug>`), the client's own
 * signals (`work`, `ci`), and request signals (`hub_set_context`, request headers, or `_meta`: `project:api`).
 */
export const ContextSignal = Resource.Label;
export type ContextSignal = Resource.Label;

export const ContextSignals = Resource.Labels;

/** Where a context signal comes from. */
export const Source = Schema.Literals(["harness", "client", "request"]);
export type Source = typeof Source.Type;

/**
 * A context signal agx hub has seen, which pickers suggest: harnesses it knows or saw (`harness`), clients' slugs and
 * signals (`client`), and signals requests sent (`request`).
 */
export const KnownSignal = Schema.Struct({ signal: ContextSignal, source: Source });
export type KnownSignal = typeof KnownSignal.Type;

/** The `_meta` key a client sends context signals under, per request: a list of signals. */
export const metaKey = "agx-hub/signals";

/** Legacy `_meta` key still accepted from older launchers alongside `metaKey`. */
export const legacyMetaKey = "agx-hub/tags";

/** The signal naming a harness: `harness:codex`. */
export const harness = (name: Harness.HarnessName): ContextSignal => `harness:${name}`;

/** The signal naming a client by its slug: `client:work-laptop`. */
export const client = (slug: string): ContextSignal => `client:${slug}`;

/** The signals a client gives a context: `client:<slug>` and each of its own signals, excluding reserved keys. */
export const ofClient = (of: {
  readonly slug: string;
  readonly signals: ReadonlyArray<string>;
}): ReadonlyArray<ContextSignal> => [...new Set([client(of.slug), ...withoutReserved(of.signals)])];

/**
 * The signal naming the harness definition a launcher started (`X-Agx-Harness-Definition`): `harness-def:codex-lb`,
 * beside `harness:codex`.
 */
export const harnessDefinition = (name: Harness.HarnessName): ContextSignal => `harness-def:${name}`;

/**
 * The keys of signals agx hub derives itself (`harness:<name>`, `harness-def:<definition>`, `client:<slug>`), which
 * no client or request may forge.
 */
export const reservedKeys: ReadonlyArray<string> = ["harness", "harness-def", "client"];

/**
 * `signals` without those under agx hub's reserved keys: a client or request sending `client:build-server` cannot
 * spoof another client's identity.
 */
export const withoutReserved = (signals: ReadonlyArray<string>): ReadonlyArray<string> =>
  signals.filter((signal) => !reservedKeys.includes(keyOf(signal)));

/** The signals of a context, each once, sorted. */
export const union = (...lists: ReadonlyArray<ReadonlyArray<string>>): ReadonlyArray<ContextSignal> =>
  [...new Set(lists.flat())].filter(Resource.isLabel).toSorted();

/**
 * The group a signal belongs to in a `signals` condition: its key, the part before the first `:` (`harness` for
 * `harness:codex`), or `""` for a signal without one (`work`).
 */
export const keyOf = (signal: string): string => {
  const colon = signal.indexOf(":");
  return colon === -1 ? "" : signal.slice(0, colon);
};

/** A condition's signals grouped by key, in the order keys first appear. */
export const groups = (
  signals: ReadonlyArray<string>,
): ReadonlyArray<{ readonly key: string; readonly signals: ReadonlyArray<string> }> => {
  const byKey = new Map<string, Array<string>>();
  for (const signal of signals) {
    const key = keyOf(signal);
    byKey.set(key, [...(byKey.get(key) ?? []), signal]);
  }
  return [...byKey].map(([key, grouped]) => ({ key, signals: grouped }));
};
