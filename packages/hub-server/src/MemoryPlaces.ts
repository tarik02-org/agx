/** Which memories a session reaches, by its client and context, and where one it writes goes. */
import type * as Client from "@agx-hub/domain/Client";
import * as Memory from "@agx-hub/domain/Memory";
import * as Selection from "@agx-hub/domain/Selection";
import * as Effect from "effect/Effect";
import * as SelectionEngine from "./SelectionEngine.ts";

/** A session's client and the context it works in. */
export interface Here {
  readonly clientId: Client.ClientId;
  readonly context: Selection.Context;
}

const pathOf = (context: Selection.Context): string | undefined =>
  Selection.Context.guards.Path(context) ? context.path : undefined;

/** A place as memories are kept under it: the remote as `host/owner/repo`, the path without a trailing slash. */
export const normalize = (place: Memory.Place): Memory.Place =>
  Memory.Place.match(place, {
    Global: () => place,
    Machine: () => place,
    Repo: ({ gitRemote }) => Memory.Place.cases.Repo.make({ gitRemote: SelectionEngine.normalizeGitRemote(gitRemote) }),
    Project: ({ clientId, path }) =>
      Memory.Place.cases.Project.make({ clientId, path: SelectionEngine.pathAndAncestors(path)[0] ?? path }),
  });

/** Whether two normalized places are the same, so a name is taken in one when it is in the other. */
export const keyOf = (place: Memory.Place): string =>
  Memory.Place.match(place, {
    Global: () => "global",
    Machine: ({ clientId }) => `machine ${clientId}`,
    Repo: ({ gitRemote }) => `repo ${gitRemote}`,
    Project: ({ clientId, path }) => `project ${clientId} ${path}`,
  });

/** Every place whose memories apply here: the path's directory and the ones above it, the repository, the client, all. */
export const reachable = ({ clientId, context }: Here): ReadonlyArray<Memory.Place> => {
  const path = pathOf(context);
  const gitRemote = Selection.gitRemoteOf(context);
  return [
    ...(path === undefined ? [] : SelectionEngine.pathAndAncestors(path)).map((directory) =>
      Memory.Place.cases.Project.make({ clientId, path: directory }),
    ),
    ...(gitRemote === undefined ? [] : [normalize(Memory.Place.cases.Repo.make({ gitRemote }))]),
    Memory.Place.cases.Machine.make({ clientId }),
    Memory.Place.cases.Global.make({}),
  ];
};

const invalid = (message: string) => Effect.fail(new Memory.MemoryInvalid({ message }));

/**
 * Where a memory of `scope` written here goes: without a scope the repository, else the directory; `path` names a
 * directory above the session's for `project`. Global and machine memories are never a default, as they reach further
 * than the work at hand.
 */
export const placeFor = (
  { clientId, context }: Here,
  scope: Memory.Scope | undefined,
  path: string | undefined,
): Effect.Effect<Memory.Place, Memory.MemoryInvalid> => {
  const gitRemote = Selection.gitRemoteOf(context);
  const here = pathOf(context);
  const wanted = scope ?? (path !== undefined ? "project" : gitRemote !== undefined ? "repo" : "project");
  if (path !== undefined && wanted !== "project") {
    return invalid("path goes with scope project only");
  }
  switch (wanted) {
    case "global":
      return Effect.succeed(Memory.Place.cases.Global.make({}));
    case "machine":
      return Effect.succeed(Memory.Place.cases.Machine.make({ clientId }));
    case "repo":
      return gitRemote === undefined
        ? invalid("agx hub knows no Git remote for this session; tell it with hub_set_context, or use another scope")
        : Effect.succeed(normalize(Memory.Place.cases.Repo.make({ gitRemote })));
    case "project": {
      if (here === undefined) {
        return invalid(
          scope === undefined
            ? "agx hub knows neither the repository nor the directory of this session; tell it with hub_set_context, or pass scope machine or global"
            : "agx hub knows no directory for this session; tell it with hub_set_context, or use another scope",
        );
      }
      const place = normalize(Memory.Place.cases.Project.make({ clientId, path: path ?? here }));
      return reachable({ clientId, context }).some((candidate) => keyOf(candidate) === keyOf(place))
        ? Effect.succeed(place)
        : invalid(`path must be this session's directory (${here}) or one above it`);
    }
  }
};
