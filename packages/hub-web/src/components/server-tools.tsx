/**
 * An MCP server's tools, listed live with your access to it, each with its policy: allow, ask first, or block (the
 * tool is hidden). Saving writes the server's policy; who may save is who may change the server.
 */
import * as Resource from "@agx-hub/domain/Resource";
import { useMutation, useQuery } from "@tanstack/react-query";
import { CircleAlert, RefreshCw, Wrench } from "lucide-react";
import * as Match from "effect/Match";
import { useState } from "react";
import * as Api from "#/api/Api.ts";
import * as Resources from "#/api/Resources.ts";
import { runtime } from "#/api/runtime.ts";
import { SelectControl } from "#/components/choice.tsx";
import { LoadAlert } from "#/components/errors.tsx";
import { Alert, AlertDescription, AlertTitle } from "#/components/ui/alert.tsx";
import { Badge } from "#/components/ui/badge.tsx";
import { Button } from "#/components/ui/button.tsx";
import { EmptyState } from "#/components/list.tsx";
import { Skeleton } from "#/components/ui/skeleton.tsx";

type McpSpec = typeof Resource.ResourceSpec.cases.McpServer.Type;

const policies: ReadonlyArray<Resource.ToolPolicy> = ["allow", "ask", "block"];
const policyLabels: Readonly<Record<Resource.ToolPolicy, string>> = {
  allow: "Allow",
  ask: "Ask first",
  block: "Block (hidden)",
};
const policyDetails: Readonly<Record<Resource.ToolPolicy, string>> = {
  allow: "Calls go straight through",
  ask: "You approve each call, in the harness or on Approvals",
  block: "Harnesses never see the tool",
};
/** Whether two policies say the same for every tool. */
const samePolicy = (a: Resource.McpServerPolicy, b: Resource.McpServerPolicy): boolean =>
  a.default === b.default &&
  Object.keys(a.tools).length === Object.keys(b.tools).length &&
  Object.entries(a.tools).every(([tool, policy]) => b.tools[tool] === policy);

const toPolicy = (value: string): Resource.ToolPolicy | undefined => policies.find((candidate) => candidate === value);

const viaLabel = (via: "personal" | "shared" | "anonymous" | null, credentialName: string | null): string =>
  Match.value(via).pipe(
    Match.when("personal", () => "with your connection"),
    Match.when("shared", () => `with the shared credential ${credentialName ?? ""}`),
    Match.when("anonymous", () => "anonymously"),
    Match.orElse(() => ""),
  );

/** A server's spec with some of its fields changed. */
export const changeSpec = (spec: McpSpec, patch: Partial<Pick<McpSpec, "url" | "auth" | "policy">>): McpSpec => {
  const fields = { url: spec.url, auth: spec.auth, policy: spec.policy, ...patch };
  return Resource.ResourceSpec.cases.McpServer.make(
    spec.callTimeoutSeconds === undefined ? fields : { ...fields, callTimeoutSeconds: spec.callTimeoutSeconds },
  );
};

export function ServerTools({
  resource,
  spec,
  editable,
}: {
  readonly resource: Resource.Resource;
  readonly spec: McpSpec;
  readonly editable: boolean;
}) {
  const tools = useQuery(Api.serverTools(resource.id));
  const [policy, setPolicy] = useState<Resource.McpServerPolicy>(spec.policy);
  const dirty = !samePolicy(policy, spec.policy);
  const save = useMutation({
    mutationFn: () =>
      runtime.runPromise(
        Resources.update(resource.id, {
          name: resource.name,
          description: resource.description,
          spec: changeSpec(spec, { policy }),
        }),
      ),
    meta: { error: { title: "Could not save the policy" }, invalidates: [Api.keys.resources] },
  });
  const fetched = tools.data?.tools ?? [];
  const names = [...new Set([...fetched.map((tool) => tool.name), ...Object.keys(policy.tools)])];
  const setTool = (name: string, value: string) => {
    const chosen = toPolicy(value);
    const rest = Object.fromEntries(Object.entries(policy.tools).filter(([tool]) => tool !== name));
    setPolicy({ default: policy.default, tools: chosen === undefined ? rest : { ...rest, [name]: chosen } });
  };

  return (
    <div className="grid gap-4">
      <div className="flex flex-wrap items-end gap-3">
        <div className="grid min-w-56 flex-1 gap-1.5 sm:max-w-xs">
          <span className="text-sm font-medium">Policy for its tools</span>
          <SelectControl
            aria-label="Policy for its tools"
            value={policy.default}
            disabled={!editable}
            onValueChange={(value) => setPolicy({ default: toPolicy(value) ?? "allow", tools: policy.tools })}
            options={policies.map((candidate) => ({
              value: candidate,
              label: policyLabels[candidate],
              detail: policyDetails[candidate],
            }))}
          />
        </div>
        <Button variant="outline" disabled={tools.isFetching} onClick={() => void tools.refetch()}>
          <RefreshCw className={tools.isFetching ? "animate-spin" : undefined} />
          {tools.isFetching ? "Loading…" : "Reload tools"}
        </Button>
        {editable ? (
          <Button disabled={!dirty || save.isPending} onClick={() => save.mutate()}>
            {save.isPending ? "Saving…" : "Save policy"}
          </Button>
        ) : null}
      </div>
      <LoadAlert query={tools} what="the tools" />
      {tools.data?.error === null || tools.data?.error === undefined ? null : (
        <Alert variant="destructive">
          <CircleAlert />
          <AlertTitle>The server did not list its tools</AlertTitle>
          <AlertDescription>{tools.data.error}</AlertDescription>
        </Alert>
      )}
      {tools.isPending ? (
        <div className="grid gap-2" role="status" aria-label="Loading the tools">
          <Skeleton className="h-10 w-full" />
          <Skeleton className="h-10 w-full" />
          <Skeleton className="h-10 w-2/3" />
        </div>
      ) : null}
      {tools.data !== undefined && tools.data.error === null ? (
        <p className="text-xs text-muted-foreground">
          {fetched.length} tool{fetched.length === 1 ? "" : "s"}, listed{" "}
          {viaLabel(tools.data.via, tools.data.credentialName)}.
          {
            " Harnesses see them under the names shown, or find them with hub_search_tools when their credential loads tools by search."
          }
        </p>
      ) : null}
      {tools.isSuccess && tools.data.error === null && names.length === 0 ? (
        <EmptyState icon={Wrench} title="No tools" description="The server lists no tools for this access." />
      ) : null}
      {names.length === 0 ? null : (
        <div className="divide-y rounded-lg border">
          {names.map((name) => {
            const tool = fetched.find((candidate) => candidate.name === name);
            return (
              <div key={name} className="flex flex-wrap items-center gap-3 px-3 py-2.5">
                <div className="min-w-0 flex-1 basis-56">
                  <div className="flex min-w-0 items-center gap-2">
                    <span className="truncate font-mono text-sm">{tool?.title ?? name}</span>
                    {tool === undefined && tools.data !== undefined ? (
                      <Badge variant="outline">not listed</Badge>
                    ) : null}
                  </div>
                  {tool === undefined ? null : (
                    <div className="line-clamp-2 text-xs text-muted-foreground">
                      <span className="font-mono">{tool.namespacedName}</span>
                      {tool.description !== "" ? " · " : null}
                      {tool.description}
                    </div>
                  )}
                </div>
                <SelectControl
                  size="sm"
                  className="w-44"
                  aria-label={`Policy of ${name}`}
                  value={policy.tools[name] ?? ""}
                  disabled={!editable}
                  onValueChange={(value) => setTool(name, value)}
                  options={[
                    { value: "", label: `Default (${policyLabels[policy.default].toLowerCase()})` },
                    ...policies.map((candidate) => ({ value: candidate, label: policyLabels[candidate] })),
                  ]}
                />
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}
