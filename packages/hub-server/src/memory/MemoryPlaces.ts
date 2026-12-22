/** Which memories a session reaches, by its client and context, and where one it writes goes. */
import type * as Client from "@agx-hub/domain/Client";
import * as Memory from "@agx-hub/domain/Memory";
import type * as NamedContext from "@agx-hub/domain/NamedContext";
import * as Selection from "@agx-hub/domain/Selection";
import * as Effect from "effect/Effect";
import * as SelectionEngine from "../SelectionEngine.ts";

/** Where a session is: its client, the context it works in and that context's signals. */
export interface Session {
  readonly clientId: Client.ClientId;
  readonly context: Selection.Context;
  readonly signals: ReadonlyArray<string>;
}

/** A session with the named contexts of its person that match it. */
export interface Here extends Session {
  readonly contexts: ReadonlyArray<NamedContext.NamedContext>;
}

/** The named contexts, of those a person may use, that match a session: any clause of one holds. */
export const matching = (
  contexts: ReadonlyArray<NamedContext.NamedContext>,
  session: Session,
): ReadonlyArray<NamedContext.NamedContext> =>
  contexts.filter(({ clauses }) =>
    clauses.some((clause) => SelectionEngine.matchConditions(clause, session) !== undefined),
  );

const pathOf = (context: Selection.Context): string | undefined =>
  Selection.Context.guards.Path(context) ? context.path : undefined;

/** A place as memories are kept under it: the remote as `host/owner/repo`, the path without a trailing slash. */
export const normalize = (place: Memory.Place): Memory.Place =>
  Memory.Place.match(place, {
    Global: () => place,
    Machine: () => place,
    Context: () => place,
    Repo: ({ gitRemote }) => Memory.Place.cases.Repo.make({ gitRemote: SelectionEngine.normalizeGitRemote(gitRemote) }),
    Project: ({ clientId, path }) =>
      Memory.Place.cases.Project.make({ clientId, path: SelectionEngine.pathAndAncestors(path)[0] ?? path }),
  });

/** Whether two normalized places are the same, so a name is taken in one when it is in the other. */
export const keyOf = (place: Memory.Place): string =>
  Memory.Place.match(place, {
    Global: () => "global",
    Machine: ({ clientId }) => `machine ${clientId}`,
    Context: ({ contextId }) => `context ${contextId}`,
    Repo: ({ gitRemote }) => `repo ${gitRemote}`,
    Project: ({ clientId, path }) => `project ${clientId} ${path}`,
  });

/**
 * Every place whose memories apply here: the path's directory and the ones above it, the repository, the
 * matching named contexts, the client, all.
 */
export const reachable = ({ clientId, context, contexts }: Here): ReadonlyArray<Memory.Place> => {
  const path = pathOf(context);
  const gitRemote = Selection.gitRemoteOf(context);
  return [
    ...(path === undefined ? [] : SelectionEngine.pathAndAncestors(path)).map((directory) =>
      Memory.Place.cases.Project.make({ clientId, path: directory }),
    ),
    ...(gitRemote === undefined ? [] : [normalize(Memory.Place.cases.Repo.make({ gitRemote }))]),
    ...contexts.map(({ id }) => Memory.Place.cases.Context.make({ contextId: id })),
    Memory.Place.cases.Machine.make({ clientId }),
    Memory.Place.cases.Global.make({}),
  ];
};

const invalid = (message: string) => Effect.fail(new Memory.MemoryInvalid({ message }));

/** Where a memory is to go, as an agent says it. */
export interface Wanted {
  readonly scope?: Memory.Scope | undefined;
  /** With `project`: a directory above the session's. */
  readonly path?: string | undefined;
  /** With `context`: which named context. */
  readonly context?: string | undefined;
}

/**
 * Where a memory written here goes: `path` and `context` name their scope, and without any the repository, else the
 * directory. The wider scopes are never a default, as they reach further than the work at hand.
 */
export const placeFor = (here: Here, wanted: Wanted): Effect.Effect<Memory.Place, Memory.MemoryInvalid> => {
  const { clientId, context, contexts } = here;
  const gitRemote = Selection.gitRemoteOf(context);
  const directory = pathOf(context);
  const named =
    wanted.context !== undefined
      ? "context"
      : wanted.path !== undefined || gitRemote === undefined
        ? "project"
        : "repo";
  const scope = wanted.scope ?? named;
  if (wanted.path !== undefined && scope !== "project") {
    return invalid("path goes with scope project only");
  }
  if (wanted.context !== undefined && scope !== "context") {
    return invalid("context goes with scope context only");
  }
  switch (scope) {
    case "global":
      return Effect.succeed(Memory.Place.cases.Global.make({}));
    case "machine":
      return Effect.succeed(Memory.Place.cases.Machine.make({ clientId }));
    case "context": {
      const found = contexts.find(({ id }) => id === wanted.context);
      if (found !== undefined) {
        return Effect.succeed(Memory.Place.cases.Context.make({ contextId: found.id }));
      }
      return invalid(
        contexts.length === 0
          ? "No named context of the user matches this session; they make one on the Rules & Contexts page"
          : `Pass as context one that matches this session: ${contexts.map(({ id }) => id).join(", ")}`,
      );
    }
    case "repo":
      return gitRemote === undefined
        ? invalid("agx hub knows no Git remote for this session; tell it with hub_set_context, or use another scope")
        : Effect.succeed(normalize(Memory.Place.cases.Repo.make({ gitRemote })));
    case "project": {
      if (directory === undefined) {
        return invalid(
          wanted.scope === undefined
            ? "agx hub knows neither the repository nor the directory of this session; tell it with hub_set_context, or pass scope machine or global"
            : "agx hub knows no directory for this session; tell it with hub_set_context, or use another scope",
        );
      }
      const place = normalize(Memory.Place.cases.Project.make({ clientId, path: wanted.path ?? directory }));
      return reachable(here).some((candidate) => keyOf(candidate) === keyOf(place))
        ? Effect.succeed(place)
        : invalid(`path must be this session's directory (${directory}) or one above it`);
    }
  }
};
