import * as Schema from "effect/Schema";
import * as ContextSignal from "./ContextSignal.ts";
import * as Resource from "./Resource.ts";
import * as Session from "./Session.ts";

export const ContextId = Resource.Slug.pipe(Schema.brand("ContextId"));
export type ContextId = typeof ContextId.Type;

export const Pattern = Schema.Trimmed.check(Schema.isMinLength(1), Schema.isMaxLength(1000));

const values = <S extends Schema.Top>(value: S) =>
  Schema.optionalKey(Schema.Array(value).check(Schema.isMinLength(1), Schema.isMaxLength(50)));

/**
 * One conjunction of session conditions: every field given must hold. Empty means always.
 *
 * - `signals`: context signals (`ContextSignal`), grouped by key (before `:`); any signal in a group may match,
 *   every group must hold;
 * - `path`: `/`-separated globs matched against the context's path and each of its ancestors; any may match;
 * - `gitRemote`: globs over the normalized remote `host/owner/repo`; any may match.
 */
export const MatchClause = Schema.Struct({
  signals: values(ContextSignal.ContextSignal),
  path: values(Pattern),
  gitRemote: values(Pattern),
});
export type MatchClause = typeof MatchClause.Type;

export const clauseKinds = ["signals", "path", "gitRemote"] as const;
export type ClauseKind = (typeof clauseKinds)[number];

/** Canonical form of a clause: unique sorted values, empty lists omitted. */
export const clauseOf = (lists: {
  readonly [K in ClauseKind]?: ReadonlyArray<string> | undefined;
}): MatchClause => {
  const when: { -readonly [K in ClauseKind]?: ReadonlyArray<string> } = {};
  for (const kind of clauseKinds) {
    const unique = [...new Set(lists[kind] ?? [])].toSorted();
    if (unique.length > 0) {
      when[kind] = unique;
    }
  }
  return when;
};

/** Whether two clauses match the exact same values, ignoring order. */
export const sameClause = (a: MatchClause, b: MatchClause): boolean =>
  clauseKinds.every((kind) => {
    const left = new Set(a[kind] ?? []);
    const right = new Set(b[kind] ?? []);
    return left.size === right.size && [...left].every((value) => right.has(value));
  });

/** Whether a clause has no conditions (matches everywhere). */
export const isEmptyClause = (clause: MatchClause): boolean =>
  (clause.signals?.length ?? 0) === 0 && (clause.path?.length ?? 0) === 0 && (clause.gitRemote?.length ?? 0) === 0;

/** How many conditions a clause has, each signal key group counting as one: more is more specific. */
export const conditionCount = (clause: MatchClause): number =>
  ContextSignal.groups(clause.signals ?? []).length +
  (clause.path === undefined ? 0 : 1) +
  (clause.gitRemote === undefined ? 0 : 1);

/** Non-empty list of match clauses on a named context: matches if ANY clause holds (OR of ANDs). */
export const MatchClauses = Schema.Array(MatchClause).check(
  Schema.isMinLength(1, { message: "Add at least one match condition" }),
  Schema.isMaxLength(20, { message: "Use at most 20 match clauses" }),
);

/**
 * A named, reusable place ("Work", "Prod", "Codex") that rules can reference instead of repeating raw globs.
 * Matches when ANY of its `clauses` holds. `ownerId` is `null` for an org-wide context, or a user's ID for a
 * personal one.
 */
export const NamedContext = Schema.Struct({
  id: ContextId,
  name: Schema.String,
  description: Schema.String,
  ownerId: Schema.NullOr(Session.UserId),
  clauses: Schema.Array(MatchClause),
  createdAt: Schema.DateTimeUtcFromString,
  updatedAt: Schema.DateTimeUtcFromString,
});
export type NamedContext = typeof NamedContext.Type;

export const CreateNamedContext = Schema.Struct({
  id: ContextId,
  name: Resource.DisplayName,
  description: Resource.Description,
  clauses: MatchClauses,
  /** Personal context visible only to its creator; absent means org-wide (owners and admins only). */
  personal: Schema.optionalKey(Schema.Boolean),
});
export type CreateNamedContext = typeof CreateNamedContext.Type;

export const UpdateNamedContext = Schema.Struct({
  name: Resource.DisplayName,
  description: Resource.Description,
  clauses: MatchClauses,
});
export type UpdateNamedContext = typeof UpdateNamedContext.Type;

export class NamedContextNotFound extends Schema.TaggedError<NamedContextNotFound>()(
  "NamedContextNotFound",
  { contextId: Schema.String },
  { httpApiStatus: 404 },
) {}

export class NamedContextIdTaken extends Schema.TaggedError<NamedContextIdTaken>()(
  "NamedContextIdTaken",
  { contextId: Schema.String },
  { httpApiStatus: 409 },
) {}

const counted = (many: number, one: string, more: string) => (many === 0 ? [] : [`${many} ${many === 1 ? one : more}`]);

export class NamedContextInUse extends Schema.TaggedError<NamedContextInUse>()(
  "NamedContextInUse",
  {
    contextId: Schema.String,
    ruleIds: Schema.Array(Schema.String),
    /** How many memories are kept for it, whoever's they are. */
    memories: Schema.Int,
  },
  { httpApiStatus: 409 },
) {
  override get message(): string {
    const users = [...counted(this.ruleIds.length, "rule", "rules"), ...counted(this.memories, "memory", "memories")];
    return `Context ${this.contextId} is still used by ${users.join(" and ")}`;
  }
}
