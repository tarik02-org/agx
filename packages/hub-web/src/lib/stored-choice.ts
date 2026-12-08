import { useSyncExternalStore } from "react";

/** Same-tab writes; other tabs hear of a change through the `storage` event. */
const changed = new EventTarget();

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

/**
 * One of `choices` the user picked, kept in `localStorage` under `key` for the whole app: every component reading it,
 * in every tab, follows a change. `fallback` until something valid is stored, and on the server.
 */
export function useStoredChoice<const Choice extends string>(
  key: string,
  choices: ReadonlyArray<Choice>,
  fallback: Choice,
): readonly [Choice, (next: Choice) => void] {
  const read = (): Choice => {
    const stored = window.localStorage.getItem(key);
    return choices.find((choice) => choice === stored) ?? fallback;
  };
  const value = useSyncExternalStore(subscribe(key), read, () => fallback);
  const set = (next: Choice) => {
    window.localStorage.setItem(key, next);
    changed.dispatchEvent(new Event(key));
  };
  return [value, set];
}
