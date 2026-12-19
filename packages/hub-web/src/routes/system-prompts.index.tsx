import * as Resource from "@agx-hub/domain/Resource";
import { createFileRoute, Link } from "@tanstack/react-router";
import * as Schema from "effect/Schema";
import { Archive, Plus, SquareTerminal } from "lucide-react";
import { CatalogList } from "#/components/catalog-list.tsx";
import { PageHeader, pageTitle } from "#/components/page.tsx";
import { opLabels, summaryOf } from "#/components/system-prompt-edit.ts";
import { Badge } from "#/components/ui/badge.tsx";
import { buttonVariants } from "#/components/ui/button.tsx";
import { cn } from "cn";

const ListSearch = Schema.Struct({
  q: Schema.optional(Schema.String),
  tag: Schema.optional(Schema.String),
});

export const Route = createFileRoute("/system-prompts/")({
  head: () => ({ meta: [{ title: pageTitle("System prompts") }] }),
  validateSearch: Schema.toStandardSchemaV1(ListSearch),
  component: List,
});

const specOf = (resource: Resource.Resource) =>
  Resource.ResourceSpec.guards.SystemPrompt(resource.spec) ? resource.spec : undefined;

/** The order edits apply in: by target, then by order, then by ID. */
const byTargetAndOrder = (a: Resource.Resource, b: Resource.Resource): number => {
  const left = specOf(a);
  const right = specOf(b);
  return (
    (left?.target ?? "").localeCompare(right?.target ?? "") ||
    (left?.order ?? 0) - (right?.order ?? 0) ||
    (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)
  );
};

/** What an edit does in a few words: its text's length, or its operations. */
const detailOf = (resource: Resource.Resource): string | null => {
  const spec = specOf(resource);
  if (spec === undefined) {
    return null;
  }
  if (spec.mode !== "patch") {
    return `${spec.content.length.toLocaleString()} characters`;
  }
  const kinds = [...new Set(spec.patch.map((op) => opLabels[op.op].toLowerCase()))];
  return `${spec.patch.length} ${spec.patch.length === 1 ? "operation" : "operations"}${kinds.length === 0 ? "" : `: ${kinds.join(", ")}`}`;
};

function List() {
  const search = Route.useSearch();
  const navigate = Route.useNavigate();
  const add = (
    <Link to="/system-prompts/new" className={cn(buttonVariants())}>
      <Plus />
      Add a system prompt edit
    </Link>
  );
  return (
    <>
      <PageHeader
        title="System prompts"
        description="Edits agx launchers make to a harness's own system prompt, or to what a host application adds: append, prepend, replace or patch."
      >
        <Link to="/system-prompts/captured" className={cn(buttonVariants({ variant: "outline" }))}>
          <Archive />
          Captured defaults
        </Link>
        {add}
      </PageHeader>
      <CatalogList
        kind="system_prompt"
        query={search.q}
        tag={search.tag}
        onList={(patch) => void navigate({ search: (prev) => ({ ...prev, ...patch }), replace: true })}
        compare={byTargetAndOrder}
        lead={(resource) => (
          <span
            className="w-8 shrink-0 pt-0.5 text-right font-mono text-xs text-muted-foreground tabular-nums"
            title="Order: lower applies first"
          >
            {specOf(resource)?.order}
          </span>
        )}
        badge={(resource) => {
          const spec = specOf(resource);
          return spec === undefined ? null : (
            <Badge variant="outline" className="font-normal">
              {summaryOf(spec)}
            </Badge>
          );
        }}
        detail={detailOf}
        empty={{
          icon: SquareTerminal,
          title: "No system prompt edits yet",
          description:
            "Remove a section of a harness's default prompt, rewrite a line of it, or add your own text before or after it.",
          action: add,
        }}
      />
    </>
  );
}
