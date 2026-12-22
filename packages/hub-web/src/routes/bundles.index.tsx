import type * as Bundle from "@agx-hub/domain/Bundle";
import { useQuery } from "@tanstack/react-query";
import { createFileRoute, Link } from "@tanstack/react-router";
import * as Schema from "effect/Schema";
import { Package, Plus, SearchX, Trash2, Users } from "lucide-react";
import * as Api from "#/api/Api.ts";
import * as Bundles from "#/api/Bundles.ts";
import { runtime } from "#/api/runtime.ts";
import { BundleForm, bundleDeleted } from "#/components/bundle-form.tsx";
import { TargetChips, useManages, useNames } from "#/components/config.tsx";
import type { Names } from "#/components/config.tsx";
import { targetKindOf } from "#/components/items-field.tsx";
import type { TargetKind } from "#/components/items-field.tsx";
import { ConfirmDialog } from "#/components/confirm.tsx";
import { LoadAlert } from "#/components/errors.tsx";
import { EmptyState, ListSkeleton, ListToolbar, rowClass, rowLink } from "#/components/list.tsx";
import { PageHeader, pageTitle } from "#/components/page.tsx";
import { RouteDialog, useSearchDialogs } from "#/components/route-dialog.tsx";
import { Button, buttonVariants } from "#/components/ui/button.tsx";
import { Card } from "#/components/ui/card.tsx";
import { cn } from "cn";

const BundlesDialogs = Schema.Struct({
  /** The new-bundle dialog is open. */
  new: Schema.optional(Schema.Literal("bundle")),
  /** The delete confirmation of this bundle is open. */
  delete: Schema.optional(Schema.String),
});

const BundlesSearch = Schema.Struct({
  ...BundlesDialogs.fields,
  /** What the list shows: a search, and the name order. */
  q: Schema.optional(Schema.String),
  sort: Schema.optional(Schema.Literal("desc")),
});

export const Route = createFileRoute("/bundles/")({
  head: () => ({ meta: [{ title: pageTitle("Bundles") }] }),
  validateSearch: Schema.toStandardSchemaV1(BundlesSearch),
  component: BundlesPage,
});

function BundlesPage() {
  const bundles = useQuery(Api.bundles);
  const names = useNames();
  const manages = useManages();
  const search = Route.useSearch();
  const navigate = Route.useNavigate();
  const dialogs = useSearchDialogs(BundlesDialogs);
  const setList = (patch: Partial<Pick<typeof BundlesSearch.Type, "q" | "sort">>) =>
    void navigate({ search: (prev) => ({ ...prev, ...patch }), replace: true });

  const all = bundles.data ?? [];
  const sort = search.sort ?? "asc";
  const needle = (search.q ?? "").trim().toLowerCase();
  const found = all
    .filter(
      (bundle) =>
        needle === "" ||
        [bundle.name, bundle.id, bundle.description].some((text) => text.toLowerCase().includes(needle)),
    )
    .toSorted((x, y) => (sort === "asc" ? 1 : -1) * x.name.localeCompare(y.name, undefined, { sensitivity: "base" }));

  return (
    <>
      <PageHeader
        title="Bundles"
        description="Named selections of resources, which may include other bundles. Assign a bundle as a whole on its Who gets it tab."
      >
        {manages ? (
          <Button onClick={() => dialogs.open({ new: "bundle" })}>
            <Plus />
            New bundle
          </Button>
        ) : null}
      </PageHeader>
      <LoadAlert query={bundles} what="the bundles" className="mb-4" />
      {bundles.isPending ? <ListSkeleton /> : null}
      {bundles.data?.length === 0 ? (
        <EmptyState
          icon={Package}
          title="No bundles yet"
          description={
            manages
              ? "Group resources (and other bundles) into one, then assign it as a whole on its Who gets it tab."
              : "Owners and admins group resources into bundles."
          }
        >
          {manages ? (
            <Button variant="outline" onClick={() => dialogs.open({ new: "bundle" })}>
              <Plus />
              New bundle
            </Button>
          ) : null}
        </EmptyState>
      ) : null}
      {all.length === 0 ? null : (
        <>
          <ListToolbar
            query={search.q ?? ""}
            onQuery={(q) => setList({ q: q === "" ? undefined : q })}
            placeholder="Search bundles"
            sort={sort}
            onSort={(next) => setList({ sort: next === "asc" ? undefined : next })}
          />
          {found.length === 0 ? (
            <EmptyState icon={SearchX} title="No matching bundles" description="Nothing matches this search.">
              <Button variant="outline" onClick={() => setList({ q: undefined })}>
                Clear the search
              </Button>
            </EmptyState>
          ) : (
            <Card className="py-0">
              <div className="divide-y">
                {found.map((bundle) => (
                  <BundleRow
                    key={bundle.id}
                    bundle={bundle}
                    names={names}
                    manages={manages}
                    onDelete={() => dialogs.open({ delete: bundle.id })}
                  />
                ))}
              </div>
            </Card>
          )}
        </>
      )}
      <RouteDialog value={manages ? dialogs.value.new : undefined} onClose={dialogs.close} className="sm:max-w-2xl">
        {() => (
          <BundleForm
            bundle={undefined}
            names={names}
            inDialog
            // Straight on to who gets it: a new bundle reaches no one yet.
            onSaved={(saved) =>
              void navigate({
                to: "/bundles/$bundleId",
                params: { bundleId: saved.id },
                search: { tab: "who" },
                replace: true,
              })
            }
          />
        )}
      </RouteDialog>
      <ConfirmDialog
        value={manages ? all.find((bundle) => bundle.id === dialogs.value.delete) : undefined}
        onClose={dialogs.close}
        title={(bundle) => `Delete ${bundle.name}?`}
        description={() => "Bundles and rules that name it stop handing it out. This cannot be undone."}
        confirmLabel="Delete bundle"
        pendingLabel="Deleting…"
        errorTitle={(bundle) => `Could not delete ${bundle.name}`}
        onConfirm={(bundle) => runtime.runPromise(Bundles.remove(bundle.id))}
        invalidates={bundleDeleted}
      />
    </>
  );
}

const bundleGroupOrder: ReadonlyArray<{ readonly kind: TargetKind; readonly label: string }> = [
  { kind: "mcp_server", label: "MCP servers" },
  { kind: "skill", label: "Skills" },
  { kind: "instructions", label: "Instructions" },
  { kind: "prompt", label: "Prompts" },
  { kind: "system_prompt", label: "System prompts" },
  { kind: "bundle", label: "Bundles" },
  { kind: "label", label: "Labels" },
  { kind: "missing", label: "Missing" },
];

function BundleRow({
  bundle,
  names,
  manages,
  onDelete,
}: {
  readonly bundle: Bundle.Bundle;
  readonly names: Names;
  readonly manages: boolean;
  readonly onDelete: () => void;
}) {
  const groups = bundleGroupOrder.flatMap((group) => {
    const items = bundle.items.filter((item) => targetKindOf(item, names) === group.kind);
    return items.length === 0 ? [] : [{ ...group, items }];
  });
  return (
    <div className={cn(rowClass, "flex items-start gap-3 px-4 py-3")}>
      <div className="grid min-w-0 flex-1 gap-3 md:grid-cols-[minmax(0,16rem)_minmax(0,1fr)]">
        <div className="min-w-0">
          <Link
            to="/bundles/$bundleId"
            params={{ bundleId: bundle.id }}
            data-row-link={rowLink["data-row-link"]}
            className={cn("block max-w-full truncate font-medium", rowLink.className)}
          >
            {bundle.name}
          </Link>
          <div className="truncate font-mono text-xs text-muted-foreground">{bundle.id}</div>
          {bundle.description.length === 0 ? null : (
            <div className="mt-1 line-clamp-2 text-xs break-words text-muted-foreground">{bundle.description}</div>
          )}
        </div>
        <div className="grid min-w-0 gap-2 text-sm">
          {groups.length === 0 ? <span className="text-muted-foreground">Empty</span> : null}
          {groups.map((group) => (
            <div key={group.kind} className="grid gap-1 sm:grid-cols-[5.5rem_minmax(0,1fr)] sm:items-baseline">
              <span className="text-xs font-medium text-muted-foreground">{group.label}</span>
              <TargetChips targets={group.items} names={names} showPrefix={false} />
            </div>
          ))}
        </div>
      </div>
      <div className="flex shrink-0">
        <Link
          to="/bundles/$bundleId"
          params={{ bundleId: bundle.id }}
          search={{ tab: "who" }}
          aria-label={`Who gets ${bundle.name}`}
          title="Who gets it"
          className={cn(buttonVariants({ size: "icon", variant: "ghost" }))}
        >
          <Users />
        </Link>
        {manages ? (
          <Button size="icon" variant="ghost" aria-label={`Delete ${bundle.name}`} title="Delete" onClick={onDelete}>
            <Trash2 />
          </Button>
        ) : null}
      </div>
    </div>
  );
}
