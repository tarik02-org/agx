import * as Bundle from "@agx-hub/domain/Bundle";
import * as Resource from "@agx-hub/domain/Resource";
import * as Rule from "@agx-hub/domain/Rule";
import { useQuery } from "@tanstack/react-query";
import { createFileRoute, Link } from "@tanstack/react-router";
import * as Schema from "effect/Schema";
import { ScrollText, Plus } from "lucide-react";
import * as Api from "#/api/Api.ts";
import { CatalogList } from "#/components/catalog-list.tsx";
import { MiddleTruncate } from "#/components/middle-truncate.tsx";
import { conditionsText, useNames } from "#/components/config.tsx";
import { requestOf } from "#/components/context-picker.tsx";
import { PageHeader, pageTitle } from "#/components/page.tsx";
import { MarkdownExcerpt } from "#/components/skills.tsx";
import { Badge } from "#/components/ui/badge.tsx";
import { buttonVariants } from "#/components/ui/button.tsx";
import { cn } from "#/lib/utils.ts";

const ListSearch = Schema.Struct({
  q: Schema.optional(Schema.String),
  tag: Schema.optional(Schema.String),
});

export const Route = createFileRoute("/instructions/")({
  head: () => ({ meta: [{ title: pageTitle("Instructions") }] }),
  validateSearch: Schema.toStandardSchemaV1(ListSearch),
  component: List,
});

const orderOf = (resource: Resource.Resource): number =>
  Resource.ResourceSpec.guards.Instructions(resource.spec) ? resource.spec.order : Resource.defaultInstructionsOrder;

/** The order harnesses get instructions in: by order, then by ID. */
const byOrder = (a: Resource.Resource, b: Resource.Resource): number =>
  orderOf(a) - orderOf(b) || a.id.localeCompare(b.id);

/** Whether an item reaches the resource: names it, has its tag, or is a bundle holding one that does. */
const reaches = (
  item: Bundle.Item,
  resource: Resource.Resource,
  bundles: ReadonlyArray<Bundle.Bundle>,
  seen: ReadonlySet<string> = new Set(),
): boolean =>
  Bundle.Item.match(item, {
    Resource: (ref) => ref.resourceId === resource.id,
    Tag: (ref) => Resource.allTags(resource).includes(ref.tag),
    Bundle: (ref) => {
      const bundle = bundles.find((candidate) => candidate.id === ref.bundleId);
      return (
        bundle !== undefined &&
        !seen.has(bundle.id) &&
        bundle.items.some((inner) => reaches(inner, resource, bundles, new Set([...seen, bundle.id])))
      );
    },
  });

/** The user's own rules that apply only somewhere: those with conditions. */
const isDeeper = (rule: Rule.Rule): boolean => Rule.Owner.guards.User(rule.owner) && Rule.conditionCount(rule.when) > 0;

/** A list of places as a short phrase: the first, and how many more (all of them in the title). */
const places = (wheres: ReadonlyArray<string>): string =>
  wheres.length <= 1 ? (wheres[0] ?? "") : `${wheres[0]} +${wheres.length - 1}`;

function List() {
  const search = Route.useSearch();
  const navigate = Route.useNavigate();
  const names = useNames();
  const rules = useQuery(Api.rules);
  // What the user's harnesses get without a client or project: on or off "everywhere"; their own rules with
  // conditions say where that differs.
  const selection = useQuery(Api.selection(requestOf({}, [])));
  const on = new Set((selection.data?.selected ?? []).map((entry) => entry.resource.id));
  const enforced = new Set(
    (selection.data?.selected ?? [])
      .filter((entry) => entry.steps.some((step) => step.outcome === "enforced"))
      .map((entry) => entry.resource.id),
  );
  const deeper = (rules.data ?? []).filter(isDeeper);

  const state = (resource: Resource.Resource) => {
    if (selection.data === undefined) {
      return null;
    }
    const touching = deeper.filter((rule) => rule.targets.some((target) => reaches(target, resource, names.bundles)));
    const wheres = (action: Rule.Action) =>
      touching.filter((rule) => rule.action === action).map((rule) => conditionsText(rule.when));
    const everywhere = on.has(resource.id);
    const except = everywhere && !enforced.has(resource.id) ? wheres("remove") : [];
    const only = everywhere ? [] : wheres("add");
    const [label, title] = everywhere
      ? except.length === 0
        ? ["On everywhere", undefined]
        : [`On, off ${places(except)}`, `Off ${except.join(", ")}`]
      : only.length === 0
        ? ["Off", undefined]
        : [`On ${places(only)}`, `On ${only.join(", ")}`];
    return (
      <Badge
        variant={everywhere || only.length > 0 ? "secondary" : "outline"}
        className={cn("max-w-48 shrink-0 font-normal", !everywhere && only.length === 0 && "text-muted-foreground")}
        title={title}
      >
        <MiddleTruncate text={label} />
      </Badge>
    );
  };

  const add = (
    <Link to="/instructions/new" className={cn(buttonVariants())}>
      <Plus />
      Add instructions
    </Link>
  );
  return (
    <>
      <PageHeader
        title="Instructions"
        description="Markdown your harnesses get as agx hub's server instructions, in this order: conventions, context, how you work."
      >
        {add}
      </PageHeader>
      <CatalogList
        kind="instructions"
        query={search.q}
        tag={search.tag}
        onList={(patch) => void navigate({ search: (prev) => ({ ...prev, ...patch }), replace: true })}
        compare={byOrder}
        lead={(resource) => (
          <span
            className="w-8 shrink-0 pt-0.5 text-right font-mono text-xs text-muted-foreground tabular-nums"
            title="Order: lower comes first"
          >
            {orderOf(resource)}
          </span>
        )}
        detail={(resource) =>
          Resource.ResourceSpec.guards.Instructions(resource.spec)
            ? `${resource.spec.content.length.toLocaleString()} characters`
            : null
        }
        aside={(resource) => {
          const content = Resource.ResourceSpec.guards.Instructions(resource.spec) ? resource.spec.content.trim() : "";
          return (
            <div className="flex min-w-0 items-center gap-3 max-md:pl-11">
              {content === "" ? (
                <p className="min-w-0 flex-1 text-sm text-muted-foreground italic">Empty: adds nothing.</p>
              ) : (
                <MarkdownExcerpt markdown={content} className="min-w-0 flex-1 text-muted-foreground" />
              )}
              {state(resource)}
            </div>
          );
        }}
        empty={{
          icon: ScrollText,
          title: "No instructions yet",
          description: "Write down how you like to work once; every harness you connect reads it.",
          action: add,
        }}
      />
    </>
  );
}
