import type { ApiToken } from "@agx-hub/domain";
import { useQuery } from "@tanstack/react-query";
import { createFileRoute } from "@tanstack/react-router";
import { Bot } from "lucide-react";
import * as Api from "#/api/Api.ts";
import { CredentialTags, ToolLoadingSelect } from "#/components/credential-settings.tsx";
import { LoadAlert } from "#/components/errors.tsx";
import { HarnessSetup } from "#/components/harness-setup.tsx";
import { EmptyState, ListSkeleton } from "#/components/list.tsx";
import { PageHeader, pageTitle } from "#/components/page.tsx";
import { Badge } from "#/components/ui/badge.tsx";
import { Card, CardContent } from "#/components/ui/card.tsx";

export const Route = createFileRoute("/harnesses")({
  head: () => ({ meta: [{ title: pageTitle("Signed-in harnesses") }] }),
  component: Harnesses,
});

function Harnesses() {
  const grants = useQuery(Api.grants);
  return (
    <>
      <PageHeader
        title="Signed-in harnesses"
        description="Harnesses that signed in with MCP OAuth, one per machine. Each one chooses how it gets MCP server tools, and the context tags its connections carry for rules to match (ci, env:work). Deleting the machine signs it out."
      />
      <LoadAlert query={grants} what="your signed-in harnesses" className="mb-4" />
      {grants.isPending ? <ListSkeleton /> : null}
      {grants.data?.length === 0 ? (
        <EmptyState
          icon={Bot}
          title="No signed-in harnesses"
          description="Point a harness at agx hub's MCP endpoint; its first use opens agx hub to sign in and pick the machine."
        >
          <div className="w-full max-w-xl text-left">
            <HarnessSetup />
          </div>
        </EmptyState>
      ) : null}
      {grants.data === undefined || grants.data.length === 0 ? null : (
        <Card className="py-0">
          <CardContent className="divide-y px-0">
            {grants.data.map((grant) => (
              <GrantRow key={`${grant.machine.id}:${grant.clientId}`} grant={grant} />
            ))}
          </CardContent>
        </Card>
      )}
    </>
  );
}

function GrantRow({ grant }: { readonly grant: ApiToken.OAuthGrant }) {
  const update = (payload: ApiToken.UpdateOAuthGrant) =>
    Api.run((api) =>
      api.tokens.updateGrant({ params: { machineId: grant.machine.id, clientId: grant.clientId }, payload }),
    );
  return (
    <div className="flex flex-wrap items-center gap-3 px-4 py-3">
      <div className="min-w-0 flex-1 basis-48">
        <div className="flex min-w-0 flex-wrap items-center gap-2 font-medium">
          <span className="truncate">{grant.clientName}</span>
          <Badge variant="secondary" className="max-w-full truncate">
            {grant.machine.name}
          </Badge>
        </div>
        <div className="truncate font-mono text-xs text-muted-foreground">{grant.clientId}</div>
      </div>
      <ToolLoadingSelect
        value={grant.toolLoading}
        label={grant.clientName}
        onChange={(toolLoading) => update({ toolLoading })}
        invalidates={Api.keys.grants}
      />
      <CredentialTags tags={grant.tags} onChange={(tags) => update({ tags })} invalidates={Api.keys.grants} />
    </div>
  );
}
