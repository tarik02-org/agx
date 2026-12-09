import * as Resource from "@agx-hub/domain/Resource";
import { createFileRoute, Link } from "@tanstack/react-router";
import * as Schema from "effect/Schema";
import { MessageSquareText, Plus } from "lucide-react";
import { CatalogList } from "#/components/catalog-list.tsx";
import { PageHeader, pageTitle } from "#/components/page.tsx";
import { buttonVariants } from "#/components/ui/button.tsx";
import { cn } from "#/lib/utils.ts";

const ListSearch = Schema.Struct({
  q: Schema.optional(Schema.String),
  tag: Schema.optional(Schema.String),
});

export const Route = createFileRoute("/prompts/")({
  head: () => ({ meta: [{ title: pageTitle("Prompts") }] }),
  validateSearch: Schema.toStandardSchemaV1(ListSearch),
  component: List,
});

function List() {
  const search = Route.useSearch();
  const navigate = Route.useNavigate();
  const add = (
    <Link to="/prompts/new" className={cn(buttonVariants())}>
      <Plus />
      Add a prompt
    </Link>
  );
  return (
    <>
      <PageHeader
        title="Prompts"
        description="Templates your harnesses offer as MCP prompts, with arguments filled in when used."
      >
        {add}
      </PageHeader>
      <CatalogList
        kind="prompt"
        query={search.q}
        tag={search.tag}
        onList={(patch) => void navigate({ search: (prev) => ({ ...prev, ...patch }), replace: true })}
        detail={(resource) =>
          Resource.ResourceSpec.guards.Prompt(resource.spec)
            ? resource.spec.arguments.length === 0
              ? "No arguments"
              : `Arguments: ${resource.spec.arguments.map((argument) => argument.name).join(", ")}`
            : null
        }
        empty={{
          icon: MessageSquareText,
          title: "No prompts yet",
          description: "Save a prompt you type often, with arguments; harnesses list it by its ID.",
          action: add,
        }}
      />
    </>
  );
}
