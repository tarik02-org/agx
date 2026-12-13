/**
 * What the app keeps in this browser's `localStorage`, for the whole app: each item a key and the schema its value is
 * decoded with when read and encoded with when written. A stored value that does not decode is as good as none.
 */
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { useSyncExternalStore } from "react";

export interface StoredItem<A> {
  readonly key: string;
  readonly decode: (stored: string) => Option.Option<A>;
  readonly encode: (value: A) => Option.Option<string>;
}

/** An item under `key`, its value kept as `schema` encodes it: the string `localStorage` holds. */
const storedItem = <A>(key: string, schema: Schema.Codec<A, string>): StoredItem<A> => {
  const decode = Schema.decodeUnknownOption(schema);
  const encode = Schema.encodeOption(schema);
  return { key, decode, encode };
};

/** How Markdown files show: rendered or as their source. */
export const MarkdownMode = Schema.Literals(["rendered", "source"]);
export type MarkdownMode = typeof MarkdownMode.Type;
export const isMarkdownMode = Schema.is(MarkdownMode);

export const markdownModeSetting = storedItem("agx-hub:markdown-mode", MarkdownMode);

/** Set once My setup was opened, so Home's checklist can tick it; nothing else depends on it. */
export const seenSetup = storedItem("agx-hub.seen-setup", Schema.Literal("yes"));

/** Whether to always show team/organization UI even in a single-user workspace. */
export const TeamUiMode = Schema.Literals(["auto", "always"]);
export type TeamUiMode = typeof TeamUiMode.Type;
export const teamUiSetting = storedItem("agx-hub:team-ui", TeamUiMode);

/** Whether the desktop sidebar shows only icons. */
export const SidebarMode = Schema.Literals(["expanded", "collapsed"]);
export type SidebarMode = typeof SidebarMode.Type;
export const sidebarSetting = storedItem("agx-hub:sidebar", SidebarMode);

/** The item's value, if this browser keeps a valid one; none on the server (the prerendered shell). */
export const readStored = <A>(item: StoredItem<A>): Option.Option<A> =>
  typeof window === "undefined"
    ? Option.none()
    : Option.flatMap(Option.fromNullishOr(window.localStorage.getItem(item.key)), item.decode);

/** Same-tab writes; other tabs hear of a change through the `storage` event. */
const changed = new EventTarget();

/** Keeps the item's value; one its schema cannot encode is not kept, as one that does not decode is not read. */
export const writeStored = <A>(item: StoredItem<A>, value: A): void => {
  const encoded = item.encode(value);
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
