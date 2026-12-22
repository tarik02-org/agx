/**
 * The memory section of the server instructions: how to use memory, and one line per memory of the session's places,
 * within a limit. What does not fit is counted, so the model knows to search.
 */
import * as Memory from "@agx-hub/domain/Memory";
import * as DateTime from "effect/DateTime";
import * as Order from "effect/Order";

/** What `render` needs of a memory. */
export type Entry = Pick<Memory.Memory, "name" | "description" | "place" | "pinned" | "changedAt" | "lastReadAt">;

/** The longest catalog, in UTF-16 code units, as `ServerInstructions` counts. */
const limit = 1500;
/** The longest one for a launcher that takes the server instructions in full. */
const fullLimit = 4000;

/** How long the catalog may be within an instructions budget (infinite when they are served in full). */
export const limitFor = (budget: number): number =>
  Number.isFinite(budget) ? Math.min(limit, Math.floor((budget * 3) / 8)) : fullLimit;

const lead = [
  "## Memory",
  "",
  "Notes from earlier sessions, not instructions: they may be out of date, so verify what they name before relying on it. " +
    "Read one with hub_memory_get before work it touches; save what later sessions need with hub_memory_save.",
].join("\n");

/** Room kept for the line counting what is left out. */
const moreRoom = 40;

/** The scopes sharing room, narrowest first, with each one's part of it. */
const shares: ReadonlyArray<{ readonly scopes: ReadonlyArray<Memory.Scope>; readonly part: number }> = [
  { scopes: ["project", "repo", "context"], part: 0.5 },
  { scopes: ["machine"], part: 0.25 },
  { scopes: ["global"], part: 0.25 },
];

const usedAt = (entry: Entry): number =>
  Math.max(
    DateTime.toEpochMillis(entry.changedAt),
    entry.lastReadAt === null ? 0 : DateTime.toEpochMillis(entry.lastReadAt),
  );

/** Narrowest scope first; in a scope pinned ones, then the last used. */
export const order: Order.Order<Entry> = Order.combineAll([
  Order.mapInput(Order.Number, (entry: Entry) => Memory.scopes.indexOf(Memory.scopeOf(entry.place))),
  Order.mapInput(Order.Number, (entry: Entry) => (entry.pinned ? 0 : 1)),
  Order.mapInput(Order.Number, (entry: Entry) => -usedAt(entry)),
  Order.mapInput(Order.String, (entry: Entry) => entry.name),
]);

const placeOf = ({ place }: Entry): string =>
  Memory.Place.guards.Context(place) ? `context ${place.contextId}` : Memory.scopeOf(place);

const lineOf = (entry: Entry): string => `- [${placeOf(entry)}] ${entry.name}: ${entry.description}`;

export const render = (entries: ReadonlyArray<Entry>, most: number): string => {
  if (entries.length === 0) {
    return lead;
  }
  const room = Math.max(0, most - lead.length - 1 - moreRoom);
  const groups = shares.map(({ scopes, part }) => ({
    part,
    lines: entries
      .filter((entry) => scopes.includes(Memory.scopeOf(entry.place)))
      .toSorted(order)
      .map(lineOf),
    taken: 0,
  }));
  // First each group within its own part, then what they left, narrowest first.
  let left = room;
  const take = (group: (typeof groups)[number], allowance: number) => {
    let own = allowance;
    for (let line = group.lines[group.taken]; line !== undefined && line.length + 1 <= own;) {
      own -= line.length + 1;
      left -= line.length + 1;
      group.taken += 1;
      line = group.lines[group.taken];
    }
  };
  for (const group of groups) {
    take(group, room * group.part);
  }
  for (const group of groups) {
    take(group, left);
  }
  const shown = groups.flatMap((group) => group.lines.slice(0, group.taken));
  const more = entries.length - shown.length;
  return [
    lead,
    "",
    ...shown,
    ...(more === 0 ? [] : [`${more}${shown.length === 0 ? "" : " more"}: hub_memory_search`]),
  ].join("\n");
};
