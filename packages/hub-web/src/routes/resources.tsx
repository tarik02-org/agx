import { createFileRoute, Navigate } from "@tanstack/react-router";

/** The old mixed list of resources: each kind has its own page now, starting with MCP servers. */
export const Route = createFileRoute("/resources")({
  component: function Resources() {
    return <Navigate to="/servers" search={{}} replace />;
  },
});
