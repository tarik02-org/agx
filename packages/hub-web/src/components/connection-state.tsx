import * as Resource from "@agx-hub/domain/Resource";
import type * as Credential from "@agx-hub/domain/Credential";
import { CircleAlert, CircleCheck } from "lucide-react";
import type { ComponentProps, ReactNode } from "react";
import { Badge } from "#/components/ui/badge.tsx";

/**
 * Whether the signed-in user's calls to an MCP server work with one of their connections, in a few words; nothing while
 * it is unknown. With `connection`, that one: a connection other than `default` is the user's own, and nothing shared
 * stands in for it. Without, any of them: how many are connected, else what `default` falls back to. `action`
 * follows a "Needs your sign-in", to connect right there.
 */
export function ConnectionState({
  server,
  connection: named,
  action,
}: {
  readonly server: Credential.ServerConnections | undefined;
  readonly connection?: Resource.ConnectionName;
  readonly action?: ReactNode;
}) {
  if (server === undefined) {
    return null;
  }
  const connection = named ?? Resource.defaultConnection;
  const connected = server.connections.filter((candidate) =>
    named === undefined
      ? candidate.status === "connected"
      : candidate.name === named && candidate.status === "connected",
  );
  const suffix = connection === Resource.defaultConnection ? "" : ` (${connection})`;
  if (connected.length > 0) {
    return (
      <span className="inline-flex shrink-0 items-center gap-1 text-xs text-emerald-700 dark:text-emerald-400">
        <CircleCheck className="size-3.5" />
        {named === undefined
          ? connected.length === 1
            ? "Connected"
            : `${connected.length} connected`
          : `Connected${suffix}`}
      </span>
    );
  }
  if (connection === Resource.defaultConnection && (server.shared !== null || server.anonymous)) {
    return <span className="text-xs text-muted-foreground">Works; connect your own for more</span>;
  }
  return (
    <span className="inline-flex shrink-0 items-center gap-2">
      <span className="inline-flex items-center gap-1 text-xs text-amber-700 dark:text-amber-400">
        <CircleAlert className="size-3.5" /> Needs your sign-in{suffix}
      </span>
      {action}
    </span>
  );
}

/** Where a connection stands, in the words every page uses. */
export const statusLabels: Readonly<Record<Credential.ConnectionStatus, string>> = {
  connected: "connected",
  error: "sign in again",
  not_connected: "not signed in",
};

const statusVariants = {
  connected: "secondary",
  error: "destructive",
  not_connected: "outline",
} as const satisfies Readonly<Record<Credential.ConnectionStatus, ComponentProps<typeof Badge>["variant"]>>;

export function StatusBadge({ status }: { readonly status: Credential.ConnectionStatus }) {
  return (
    <Badge variant={statusVariants[status]}>
      {status === "connected" ? <CircleCheck className="text-emerald-600 dark:text-emerald-400" /> : null}
      {statusLabels[status]}
    </Badge>
  );
}
