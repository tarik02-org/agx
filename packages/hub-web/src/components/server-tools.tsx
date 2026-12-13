/**
 * An MCP server's tool policy & live tool list: 1-click presets (`Allow all`, `Safe`, `Read-only`, `Ask all`),
 * annotation-class policies (`readOnly`, `write`, `destructive`), wildcard pattern rules (`delete_*`), inline display
 * of any rule tightenings affecting this server, and a searchable tool list with MCP annotation badges.
 */
import * as Resource from "@agx-hub/domain/Resource";
import type * as Rule from "@agx-hub/domain/Rule";
import { useMutation, useQuery } from "@tanstack/react-query";
import { CircleAlert, Plus, RefreshCw, ShieldAlert, Wrench, X } from "lucide-react";
import * as Match from "effect/Match";
import type * as Types from "effect/Types";
import { useState } from "react";
import * as Api from "#/api/Api.ts";
import * as Resources from "#/api/Resources.ts";
import { runtime } from "#/api/runtime.ts";
import { SelectControl } from "#/components/choice.tsx";
import { policyText, useNames } from "#/components/config.tsx";
import { LoadAlert } from "#/components/errors.tsx";
import { EmptyState, SearchBox } from "#/components/list.tsx";
import { Alert, AlertDescription, AlertTitle } from "#/components/ui/alert.tsx";
import { Badge } from "#/components/ui/badge.tsx";
import { Button } from "#/components/ui/button.tsx";
import { Input } from "#/components/ui/input.tsx";
import { Skeleton } from "#/components/ui/skeleton.tsx";
import { cn } from "cn";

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

const presets: ReadonlyArray<{
  readonly id: Exclude<Resource.PolicyPreset, "custom">;
  readonly label: string;
  readonly hint: string;
}> = [
  { id: "allow_all", label: "Allow all", hint: "Every tool allowed by default" },
  { id: "safe", label: "Safe", hint: "Read-only allowed; writes & destructive ask first" },
  { id: "read_only", label: "Read-only", hint: "Only read-only tools allowed; everything else blocked" },
  { id: "ask_all", label: "Ask all", hint: "Ask approval before every tool call" },
];

const sameAnnotations = (
  a: Resource.AnnotationPolicies | undefined,
  b: Resource.AnnotationPolicies | undefined,
): boolean => a?.readOnly === b?.readOnly && a?.write === b?.write && a?.destructive === b?.destructive;

const samePolicy = (a: Resource.McpServerPolicy, b: Resource.McpServerPolicy): boolean =>
  a.default === b.default &&
  sameAnnotations(a.annotations, b.annotations) &&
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

/** Rules whose `tighten` map targets this server (directly, by one of its labels, or `*`). */
const ruleTighteningsFor = (
  resource: Resource.Resource,
  rules: ReadonlyArray<Rule.Rule>,
): ReadonlyArray<{ readonly rule: Rule.Rule; readonly key: string; readonly policy: Rule.Tightening }> => {
  const labels = new Set(Resource.allLabels(resource));
  const result: Array<{ readonly rule: Rule.Rule; readonly key: string; readonly policy: Rule.Tightening }> = [];
  for (const rule of rules) {
    if (!rule.enabled) {
      continue;
    }
    for (const [key, policy] of Object.entries(rule.tighten)) {
      if (key === resource.id || key === "*" || (key.startsWith("label:") && labels.has(key.slice("label:".length)))) {
        result.push({ rule, key, policy });
      }
    }
  }
  return result;
};

function AnnotationBadges({ annotations }: { readonly annotations: Resource.ToolAnnotations | undefined }) {
  if (annotations === undefined) {
    return (
      <Badge variant="outline" className="font-normal text-muted-foreground">
        unannotated
      </Badge>
    );
  }
  const badges: Array<{ readonly label: string; readonly variant: "outline" | "secondary" | "destructive" }> = [];
  if (annotations.destructiveHint === true) {
    badges.push({ label: "destructive", variant: "destructive" });
  }
  if (annotations.readOnlyHint === true) {
    badges.push({ label: "read-only", variant: "secondary" });
  } else if (annotations.readOnlyHint === false && annotations.destructiveHint !== true) {
    badges.push({ label: "write", variant: "outline" });
  }
  if (badges.length === 0) {
    return (
      <Badge variant="outline" className="font-normal text-muted-foreground">
        unannotated
      </Badge>
    );
  }
  return (
    <>
      {badges.map((badge) => (
        <Badge key={badge.label} variant={badge.variant} className="font-normal">
          {badge.label}
        </Badge>
      ))}
    </>
  );
}

export function ServerTools({
  resource,
  spec,
  editable,
}: {
  readonly resource: Resource.Resource;
  readonly spec: McpSpec;
  readonly editable: boolean;
}) {
  const names = useNames();
  const tools = useQuery(Api.serverTools(resource.id));
  const rulesQuery = useQuery(Api.rules);
  const [policy, setPolicy] = useState<Resource.McpServerPolicy>(spec.policy);
  const [toolSearch, setToolSearch] = useState("");
  const [newPattern, setNewPattern] = useState("");
  const [newPatternLevel, setNewPatternLevel] = useState<Resource.ToolPolicy>("ask");
  const dirty = !samePolicy(policy, spec.policy);
  const activePreset = Resource.detectPolicyPreset(policy);
  const affectingTightenings = ruleTighteningsFor(resource, rulesQuery.data ?? []);

  const save = useMutation({
    mutationFn: () =>
      runtime.runPromise(
        Resources.update(resource.id, {
          name: resource.name,
          description: resource.description,
          spec: changeSpec(spec, { policy }),
        }),
      ),
    meta: { error: { title: "Could not save the policy" }, invalidates: [Api.keys.resources, Api.keys.selection] },
  });

  const fetched = tools.data?.tools ?? [];
  const wildcardPatterns = Object.entries(policy.tools).filter(([pattern]) => Resource.isWildcard(pattern));
  const exactToolNames = [
    ...new Set([
      ...fetched.map((tool) => tool.name),
      ...Object.keys(policy.tools).filter((k) => !Resource.isWildcard(k)),
    ]),
  ];
  const needle = toolSearch.trim().toLowerCase();
  const filteredTools = exactToolNames.filter((name) => {
    if (needle === "") {
      return true;
    }
    const tool = fetched.find((candidate) => candidate.name === name);
    return (
      name.toLowerCase().includes(needle) ||
      (tool?.title?.toLowerCase().includes(needle) ?? false) ||
      (tool?.description.toLowerCase().includes(needle) ?? false)
    );
  });

  const makePolicy = (
    nextDefault: Resource.ToolPolicy,
    nextTools: Readonly<Record<string, Resource.ToolPolicy>>,
    nextAnnotations: Resource.AnnotationPolicies | undefined = policy.annotations,
  ): Resource.McpServerPolicy => {
    const out: Types.Mutable<Resource.McpServerPolicy> = { default: nextDefault, tools: nextTools };
    if (nextAnnotations !== undefined) {
      out.annotations = nextAnnotations;
    }
    return out;
  };

  const setTool = (name: string, value: string) => {
    const chosen = toPolicy(value);
    const rest = Object.fromEntries(Object.entries(policy.tools).filter(([tool]) => tool !== name));
    setPolicy(makePolicy(policy.default, chosen === undefined ? rest : { ...rest, [name]: chosen }));
  };

  const setAnnotation = (field: "readOnly" | "write" | "destructive", raw: string) => {
    const chosen = toPolicy(raw);
    const nextAnn: Types.Mutable<Resource.AnnotationPolicies> = {};
    if (policy.annotations?.readOnly !== undefined) {
      nextAnn.readOnly = policy.annotations.readOnly;
    }
    if (policy.annotations?.write !== undefined) {
      nextAnn.write = policy.annotations.write;
    }
    if (policy.annotations?.destructive !== undefined) {
      nextAnn.destructive = policy.annotations.destructive;
    }
    if (chosen === undefined) {
      delete nextAnn[field];
    } else {
      nextAnn[field] = chosen;
    }
    setPolicy(makePolicy(policy.default, policy.tools, Object.keys(nextAnn).length === 0 ? undefined : nextAnn));
  };

  const addPattern = () => {
    const trimmed = newPattern.trim();
    if (!Resource.isToolPattern(trimmed)) {
      return;
    }
    setPolicy(makePolicy(policy.default, { ...policy.tools, [trimmed]: newPatternLevel }));
    setNewPattern("");
  };

  return (
    <div className="grid gap-5">
      {/* 1-click Policy Presets */}
      <div className="grid gap-2">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <span className="text-sm font-medium">Policy preset</span>
          <div className="flex items-center gap-2">
            <Button variant="outline" size="sm" disabled={tools.isFetching} onClick={() => void tools.refetch()}>
              <RefreshCw className={tools.isFetching ? "animate-spin" : undefined} />
              {tools.isFetching ? "Loading…" : "Reload tools"}
            </Button>
            {editable ? (
              <Button size="sm" disabled={!dirty || save.isPending} onClick={() => save.mutate()}>
                {save.isPending ? "Saving…" : "Save policy"}
              </Button>
            ) : null}
          </div>
        </div>
        <div className="grid gap-2 sm:grid-cols-2 lg:grid-cols-4">
          {presets.map((preset) => {
            const active = activePreset === preset.id;
            return (
              <button
                key={preset.id}
                type="button"
                disabled={!editable}
                onClick={() => setPolicy(Resource.policyForPreset(preset.id, policy.tools))}
                className={cn(
                  "grid gap-0.5 rounded-lg border px-3 py-2 text-left text-sm transition-colors",
                  active ? "border-primary bg-primary/5" : "hover:bg-accent/50",
                  !editable && "cursor-not-allowed opacity-60",
                )}
              >
                <span className="font-medium">{preset.label}</span>
                <span className="text-xs text-muted-foreground">{preset.hint}</span>
              </button>
            );
          })}
        </div>
      </div>

      {/* Default & Annotation-class policies */}
      <div className="grid gap-3 rounded-lg border p-3 sm:grid-cols-2 lg:grid-cols-4">
        <div className="grid gap-1">
          <span className="text-xs font-medium text-muted-foreground">Default (unannotated / fallback)</span>
          <SelectControl
            aria-label="Default tool policy"
            size="sm"
            value={policy.default}
            disabled={!editable}
            onValueChange={(value) => setPolicy(makePolicy(toPolicy(value) ?? "allow", policy.tools))}
            options={policies.map((candidate) => ({
              value: candidate,
              label: policyLabels[candidate],
              detail: policyDetails[candidate],
            }))}
          />
        </div>
        {(
          [
            ["readOnly", "Read-only tools"],
            ["write", "Write tools"],
            ["destructive", "Destructive tools"],
          ] as const
        ).map(([field, label]) => (
          <div key={field} className="grid gap-1">
            <span className="text-xs font-medium text-muted-foreground">{label}</span>
            <SelectControl
              aria-label={label}
              size="sm"
              value={policy.annotations?.[field] ?? ""}
              disabled={!editable}
              onValueChange={(value) => setAnnotation(field, value)}
              options={[
                { value: "", label: `Default (${policyLabels[policy.default].toLowerCase()})` },
                ...policies.map((candidate) => ({ value: candidate, label: policyLabels[candidate] })),
              ]}
            />
          </div>
        ))}
      </div>

      {/* Wildcard pattern overrides */}
      <div className="grid gap-2">
        <span className="text-sm font-medium">Pattern rules</span>
        <div className="flex flex-wrap items-center gap-1.5">
          {wildcardPatterns.map(([pattern, level]) => (
            <Badge key={pattern} variant="secondary" className="gap-1 font-mono font-normal">
              {pattern}: {level}
              {editable ? (
                <button
                  type="button"
                  className="cursor-pointer"
                  aria-label={`Remove pattern ${pattern}`}
                  onClick={() => setTool(pattern, "")}
                >
                  <X className="size-3" />
                </button>
              ) : null}
            </Badge>
          ))}
          {wildcardPatterns.length === 0 ? (
            <span className="text-xs text-muted-foreground">No wildcard patterns (e.g. delete_*, *_write).</span>
          ) : null}
        </div>
        {editable ? (
          <div className="flex flex-wrap items-center gap-2">
            <Input
              aria-label="Tool pattern"
              className="h-8 min-w-44 flex-1 font-mono text-sm sm:max-w-xs"
              placeholder="e.g. delete_* or *_write"
              value={newPattern}
              onChange={(event) => setNewPattern(event.target.value)}
              onKeyDown={(event) => {
                if (event.key === "Enter") {
                  event.preventDefault();
                  addPattern();
                }
              }}
            />
            <SelectControl
              aria-label="Pattern policy"
              size="sm"
              className="w-36"
              value={newPatternLevel}
              onValueChange={(value) => setNewPatternLevel(toPolicy(value) ?? "ask")}
              options={policies.map((candidate) => ({ value: candidate, label: policyLabels[candidate] }))}
            />
            <Button
              type="button"
              size="sm"
              variant="outline"
              disabled={!Resource.isToolPattern(newPattern.trim())}
              onClick={addPattern}
            >
              <Plus />
              Add pattern
            </Button>
          </div>
        ) : null}
      </div>

      {/* Rule tightenings affecting this server */}
      {affectingTightenings.length === 0 ? null : (
        <div className="grid gap-1.5 rounded-lg border bg-muted/30 p-3 text-xs">
          <div className="flex items-center gap-1.5 font-medium text-foreground">
            <ShieldAlert className="size-3.5 text-muted-foreground" />
            <span>Context rules also tighten this server</span>
          </div>
          <ul className="grid gap-1 text-muted-foreground">
            {affectingTightenings.map(({ rule, key, policy: tightening }) => (
              <li key={`${rule.id}:${key}`}>
                <span className="font-medium text-foreground">{rule.name}</span>
                {rule.contextId === null ? "" : ` (${names.contextName(rule.contextId)})`}
                {key === resource.id ? "" : ` via ${key}`}: {policyText(tightening)}
              </li>
            ))}
          </ul>
        </div>
      )}

      {/* Live upstream tools */}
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
        <div className="flex flex-wrap items-center justify-between gap-2">
          <p className="text-xs text-muted-foreground">
            {fetched.length} tool{fetched.length === 1 ? "" : "s"}, listed{" "}
            {viaLabel(tools.data.via, tools.data.credentialName)}.
          </p>
          {exactToolNames.length > 5 ? (
            <SearchBox value={toolSearch} onChange={setToolSearch} placeholder="Filter tools…" />
          ) : null}
        </div>
      ) : null}
      {tools.isSuccess && tools.data.error === null && exactToolNames.length === 0 ? (
        <EmptyState icon={Wrench} title="No tools" description="The server lists no tools for this access." />
      ) : null}
      {filteredTools.length === 0 ? null : (
        <div className="divide-y rounded-lg border">
          {filteredTools.map((name) => {
            const tool = fetched.find((candidate) => candidate.name === name);
            const effective = Resource.policyOf(policy, name, tool?.annotations);
            const explicit = policy.tools[name];
            return (
              <div key={name} className="flex flex-wrap items-center gap-3 px-3 py-2.5">
                <div className="min-w-0 flex-1 basis-56">
                  <div className="flex min-w-0 flex-wrap items-center gap-1.5">
                    <span className="truncate font-mono text-sm">{tool?.title ?? name}</span>
                    {tool === undefined && tools.data !== undefined ? (
                      <Badge variant="outline">not listed</Badge>
                    ) : (
                      <AnnotationBadges annotations={tool?.annotations} />
                    )}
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
                  className="w-48"
                  aria-label={`Policy of ${name}`}
                  value={explicit ?? ""}
                  disabled={!editable}
                  onValueChange={(value) => setTool(name, value)}
                  options={[
                    { value: "", label: `Inherited (${policyLabels[effective].toLowerCase()})` },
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
