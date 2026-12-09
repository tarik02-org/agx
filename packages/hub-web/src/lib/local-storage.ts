/**
 * What the app keeps in this browser's `localStorage`, for the whole app: each item a key and the schema its value is
 * decoded with when read and encoded with when written. A stored value that does not decode is as good as none.
 */
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { useSyncExternalStore } from "react";

export interface StoredItem<A> {
  readonly key: string;
  /** The value as `localStorage` holds it: a string. */
  readonly schema: Schema.Codec<A, string>;
}

/** How Markdown files show: rendered or as their source. */
export const MarkdownMode = Schema.Literals(["rendered", "source"]);
export type MarkdownMode = typeof MarkdownMode.Type;
export const isMarkdownMode = Schema.is(MarkdownMode);

export const markdownModeSetting: StoredItem<MarkdownMode> = { key: "agx-hub:markdown-mode", schema: MarkdownMode };

/** Set once My setup was opened, so Home's checklist can tick it; nothing else depends on it. */
export const seenSetup: StoredItem<"yes"> = { key: "agx-hub.seen-setup", schema: Schema.Literal("yes") };

/** The item's value, if this browser keeps a valid one; none on the server (the prerendered shell). */
export const readStored = <A>(item: StoredItem<A>): Option.Option<A> =>
  typeof window === "undefined"
    ? Option.none()
    : Option.flatMap(
        Option.fromNullishOr(window.localStorage.getItem(item.key)),
        Schema.decodeUnknownOption(item.schema),
      );

/** Same-tab writes; other tabs hear of a change through the `storage` event. */
const changed = new EventTarget();

/** Keeps the item's value; one its schema cannot encode is not kept, as one that does not decode is not read. */
export const writeStored = <A>(item: StoredItem<A>, value: A): void => {
  const encoded = Schema.encodeOption(item.schema)(value);
  if (Option.isSome(encoded)) {
    window.localStorage.setItem(item.key, encoded.value);
    changed.dispatchEvent(new Event(item.key));
  }
};

const listenTo = (key: string) => (listener: () => void) => {
  const onStorage = (event: StorageEvent) => {
    if (event.key === key) {
      listener();
    }
  };
  window.addEventListener("storage", onStorage);
  changed.addEventListener(key, listener);
  return () => {
    window.removeEventListener("storage", onStorage);
    changed.removeEventListener(key, listener);
  };
};

const subscriptions = new Map<string, (listener: () => void) => () => void>();

/** One function per key, so React keeps its subscription across renders. */
const subscribe = (key: string) => {
  const known = subscriptions.get(key);
  if (known !== undefined) {
    return known;
  }
  const made = listenTo(key);
  subscriptions.set(key, made);
  return made;
};

/**
 * The item's value and its setter: every component reading it, in every tab, follows a change. `fallback` until a
 * valid value is stored, and on the server.
 */
export function useStored<A>(item: StoredItem<A>, fallback: A): readonly [A, (next: A) => void] {
  const value = useSyncExternalStore(
    subscribe(item.key),
    () => Option.getOrElse(readStored(item), () => fallback),
    () => fallback,
  );
  return [value, (next: A) => writeStored(item, next)];
}
