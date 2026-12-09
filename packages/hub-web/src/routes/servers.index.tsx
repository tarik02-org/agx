import * as Resource from "@agx-hub/domain/Resource";
import type { LinkOptions } from "@tanstack/react-router";
import { useQuery } from "@tanstack/react-query";
import { createFileRoute, Link } from "@tanstack/react-router";
import * as Schema from "effect/Schema";
import { LogIn, Plug, Plus } from "lucide-react";
import * as Api from "#/api/Api.ts";
import { CatalogList } from "#/components/catalog-list.tsx";
import { ConnectionState } from "#/components/connection-state.tsx";
import { PageHeader, pageTitle } from "#/components/page.tsx";
import { authSummary, hostOf } from "#/components/server-labels.ts";
import { Badge } from "#/components/ui/badge.tsx";
import { buttonVariants } from "#/components/ui/button.tsx";
import { cn } from "#/lib/utils.ts";

const ServersSearch = Schema.Struct({
  q: Schema.optional(Schema.String),
  tag: Schema.optional(Schema.String),
});

export const Route = createFileRoute("/servers/")({
  head: () => ({ meta: [{ title: pageTitle("MCP servers") }] }),
  validateSearch: Schema.toStandardSchemaV1(ServersSearch),
  component: Servers,
});

/** A server's page, or for an unfinished one the step of adding it where it stopped. */
const serverLink = (resource: Resource.Resource): LinkOptions =>
  resource.draft
    ? { to: "/servers/new", search: { id: resource.id, step: "auth" } }
    : { to: "/servers/$resourceId", params: { resourceId: resource.id }, search: {} };

function Servers() {
  const connections = useQuery(Api.connections);
  const search = Route.useSearch();
  const navigate = Route.useNavigate();

  return (
    <>
      <PageHeader
        title="MCP servers"
        description="Tools from other MCP servers, served to your harnesses through agx hub's one endpoint, with your sign-ins kept here."
      >
        <Link to="/servers/new" search={{}} className={cn(buttonVariants())}>
          <Plus />
          Add MCP server
        </Link>
      </PageHeader>
      <CatalogList
        kind="mcp_server"
        query={search.q}
        tag={search.tag}
        onList={(patch) => void navigate({ search: (prev) => ({ ...prev, ...patch }), replace: true })}
        link={serverLink}
        badge={(resource) => (resource.draft ? <Badge variant="outline">Unfinished: continue</Badge> : null)}
        detail={(resource) =>
          Resource.ResourceSpec.guards.McpServer(resource.spec) ? (
            <>
              <span className="font-mono">{hostOf(resource.spec.url)}</span>
              <span>{authSummary(resource.spec.auth)}</span>
            </>
          ) : null
        }
        aside={(resource) => (
          <ConnectionState
            server={connections.data?.find((candidate) => candidate.resourceId === resource.id)}
            action={
              <Link
                to="/connections"
                search={{ connect: resource.id }}
                className={cn(buttonVariants({ size: "sm", variant: "outline" }))}
              >
                <LogIn />
                Connect
              </Link>
            }
          />
        )}
        empty={{
          icon: Plug,
          title: "No MCP servers yet",
          description:
            "Paste a server's URL: agx hub checks it, helps you sign in, and lists its tools before you finish.",
          action: (
            <Link to="/servers/new" search={{}} className={cn(buttonVariants())}>
              <Plus />
              Add your first MCP server
            </Link>
          ),
        }}
      />
    </>
  );
}
