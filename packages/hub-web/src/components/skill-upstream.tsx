/**
 * A fork against its upstream: whether the origin's served version moved since the fork point, what changed upstream
 * (fork point → now) and how the fork differs from upstream now, with "take upstream" actions in the editor.
 */
import * as Skill from "@agx-hub/domain/Skill";
import { useQuery } from "@tanstack/react-query";
import { GitMerge } from "lucide-react";
import type { ReactNode } from "react";
import * as Api from "#/api/Api.ts";
import { LoadAlert } from "#/components/errors.tsx";
import { Loading } from "#/components/page.tsx";
import { SkillDiff } from "#/components/lazy-code.tsx";
import { SkillName } from "#/components/skill-name.tsx";
import { CommitLabel } from "#/components/skills.tsx";
import { Alert, AlertDescription, AlertTitle } from "#/components/ui/alert.tsx";
import { emptyFiles, filesOf } from "#/lib/skill-files.ts";
import type { FileChange, Files } from "#/lib/skill-files.ts";

/** A banner on a fork whose upstream moved since the fork point; nothing otherwise. */
export function UpstreamBanner({
  status,
  children,
}: {
  readonly status: Skill.UpstreamStatus | null | undefined;
  readonly children?: ReactNode;
}) {
  if (status === null || status === undefined || (!status.changed && status.problem === null)) {
    return null;
  }
  return (
    <Alert>
      <GitMerge />
      <AlertTitle>{status.changed ? "Upstream changed" : "Upstream unavailable"}</AlertTitle>
      <AlertDescription>
        {status.changed ? (
          <span>
            <SkillName name={status.origin.skillName} /> of {status.origin.sourceId} moved from{" "}
            <CommitLabel commit={status.forkPoint?.commit ?? null} /> (the fork point) to{" "}
            <CommitLabel commit={status.current?.commit ?? null} />.
          </span>
        ) : (
          status.problem
        )}
        {children === undefined ? null : <div>{children}</div>}
      </AlertDescription>
    </Alert>
  );
}

/** What the queries name while there is no upstream to load (they are disabled then). */
const nowhere = Skill.SkillSourceId.make("none");

/** The fork point's and the current upstream version's files, once loaded. */
export function useUpstreamFiles(status: Skill.UpstreamStatus | null | undefined) {
  const origin = status?.origin;
  const forkPoint = useQuery({
    ...Api.skillContents(origin?.sourceId ?? nowhere, origin?.skillName ?? "", status?.forkPoint?.commit),
    enabled: origin !== undefined && status?.forkPoint !== null && status?.forkPoint !== undefined,
  });
  const current = useQuery({
    ...Api.skillContents(origin?.sourceId ?? nowhere, origin?.skillName ?? "", status?.current?.commit),
    enabled: origin !== undefined && status?.current !== null && status?.current !== undefined,
  });
  return {
    forkPoint,
    current,
    forkPointFiles: forkPoint.data === undefined ? emptyFiles : filesOf(forkPoint.data),
    currentFiles: current.data === undefined ? emptyFiles : filesOf(current.data),
  };
}

/**
 * The two comparisons of a fork: upstream's own changes since the fork point, and the fork (`fork`: its served files,
 * or the editor's draft) against upstream now. `take` renders the per-file actions of the second one.
 */
export function UpstreamComparison({
  status,
  fork,
  take,
}: {
  readonly status: Skill.UpstreamStatus;
  readonly fork: Files;
  readonly take?: ((change: FileChange) => ReactNode) | undefined;
}) {
  const upstream = useUpstreamFiles(status);
  const loading = upstream.forkPoint.isPending || upstream.current.isPending;
  return (
    <div className="grid gap-6">
      <LoadAlert query={upstream.forkPoint} what="the fork point" />
      <LoadAlert query={upstream.current} what="the upstream version" />
      <section className="grid gap-2">
        <h3 className="text-sm font-medium">
          Upstream changes: <CommitLabel commit={status.forkPoint?.commit ?? null} /> →{" "}
          <CommitLabel commit={status.current?.commit ?? null} />
        </h3>
        {loading && status.forkPoint !== null && status.current !== null ? (
          <Loading />
        ) : (
          <SkillDiff
            before={upstream.forkPointFiles}
            after={upstream.currentFiles}
            empty="Upstream has not changed this skill since the fork point."
            fill={false}
          />
        )}
      </section>
      <section className="grid gap-2">
        <h3 className="text-sm font-medium">
          This fork against upstream at <CommitLabel commit={status.current?.commit ?? null} />
        </h3>
        {upstream.current.isPending && status.current !== null ? (
          <Loading />
        ) : (
          <SkillDiff
            before={upstream.currentFiles}
            after={fork}
            empty="The fork has the same files as upstream."
            fill={false}
            actions={take}
          />
        )}
      </section>
    </div>
  );
}
