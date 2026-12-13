/**
 * The list of one kind of resource on its own page: a search, a tag filter, and a row per resource with what matters
 * for that kind, whether it is yours, shared, or someone else's, and whether it is on for you.
 */
import * as Resource from "@agx-hub/domain/Resource";
import { useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import type { LinkOptions } from "@tanstack/react-router";
import { SearchX } from "lucide-react";
import type { LucideIcon } from "lucide-react";
import type { ReactNode } from "react";
import * as Api from "#/api/Api.ts";
import { LoadAlert } from "#/components/errors.tsx";
import { EmptyState, ListSkeleton, rowClass, rowLink, SearchBox } from "#/components/list.tsx";
import { hasTag, TagBadges, TagFilter } from "#/components/tags.tsx";
import { Badge } from "#/components/ui/badge.tsx";
import { Card } from "#/components/ui/card.tsx";
import { cn } from "cn";

const byName = (a: Resource.Resource, b: Resource.Resource): number =>
  a.name.localeCompare(b.name, undefined, { sensitivity: "base" });

const matches = (resource: Resource.Resource, query: string): boolean => {
  const needle = query.trim().toLowerCase();
  return (
    needle === "" ||
    [resource.name, resource.id, resource.description, ...resource.labels, ...resource.autoLabels].some((text) =>
      text.toLowerCase().includes(needle),
    )
  );
};

export function CatalogList({
  kind,
  query,
  tag,
  onList,
  detail,
  lead,
  aside,
  compare = byName,
  empty,
  link = catalogLink,
  badge,
}: {
  readonly kind: Resource.ResourceKind;
  readonly query: string | undefined;
  readonly tag: string | undefined;
  readonly onList: (patch: { readonly q?: string | undefined; readonly tag?: string | undefined }) => void;
  /** The kind's own line under a row's name. */
  readonly detail: (resource: Resource.Resource) => ReactNode;
  /** Before a row's name, such as where it comes in an order. */
  readonly lead?: ((resource: Resource.Resource) => ReactNode) | undefined;
  /** The right side of a row on wide screens, under the rest on narrow ones. */
  readonly aside?: ((resource: Resource.Resource) => ReactNode) | undefined;
  /** The list's order; by name unless the kind has its own. */
  readonly compare?: ((a: Resource.Resource, b: Resource.Resource) => number) | undefined;
  readonly empty: {
    readonly icon: LucideIcon;
    readonly title: string;
    readonly description: string;
    readonly action: ReactNode;
  };
  /** Where a row's name goes; its catalog page unless the kind has its own. */
  readonly link?: ((resource: Resource.Resource) => LinkOptions) | undefined;
  /** After a row's name, such as that it is unfinished. */
  readonly badge?: ((resource: Resource.Resource) => ReactNode) | undefined;
}) {
  const resources = useQuery(Api.resources);
  const me = useQuery(Api.me);
  const ofKind = (resources.data ?? []).filter((resource) => Resource.kindOf(resource.spec) === kind);
  const shown = ofKind.filter((resource) => matches(resource, query ?? "") && hasTag(resource, tag)).toSorted(compare);
  return (
    <>
      <LoadAlert query={resources} what="the list" className="mb-4" />
      {resources.isPending ? <ListSkeleton rows={3} /> : null}
      {resources.isSuccess && ofKind.length === 0 ? (
        <EmptyState icon={empty.icon} title={empty.title} description={empty.description}>
          {empty.action}
        </EmptyState>
      ) : null}
      {ofKind.length === 0 ? null : (
        <>
          <div className="mb-4 flex flex-col gap-2 sm:flex-row sm:items-center">
            <SearchBox
              value={query ?? ""}
              onChange={(q) => onList({ q: q === "" ? undefined : q })}
              placeholder="Search"
            />
            <TagFilter resources={ofKind} value={tag} onChange={(next) => onList({ tag: next })} />
          </div>
          {shown.length === 0 ? (
            <EmptyState icon={SearchX} title="Nothing matches" description="Nothing matches this search and tag." />
          ) : (
            <Card className="py-0">
              <div className="divide-y">
                {shown.map((resource) => (
                  <div
                    key={resource.id}
                    className={cn(
                      rowClass,
                      "grid gap-x-6 gap-y-1 px-4",
                      aside === undefined
                        ? "py-3"
                        : "py-2.5 md:grid-cols-[minmax(14rem,2fr)_minmax(0,3fr)] md:items-center",
                    )}
                  >
                    <div className="flex min-w-0 gap-3">
                      {lead?.(resource)}
                      <div className="grid min-w-0 flex-1 gap-1">
                        <Head resource={resource} me={me.data?.user.id} link={link(resource)}>
                          {badge?.(resource)}
                        </Head>
                        {resource.description === "" ? null : (
                          <div className="line-clamp-1 text-sm text-muted-foreground">{resource.description}</div>
                        )}
                        <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-muted-foreground">
                          {detail(resource)}
                          <TagBadges resource={resource} limit={4} />
                        </div>
                      </div>
                    </div>
                    {aside?.(resource)}
                  </div>
                ))}
              </div>
            </Card>
          )}
        </>
      )}
    </>
  );
}

const catalogLink = (resource: Resource.Resource): LinkOptions => ({
  to: "/catalog/$resourceId",
  params: { resourceId: resource.id },
  search: {},
});

/** A row's first line: its name, ID, the kind's badges, and whose it is. */
function Head({
  resource,
  me,
  link,
  children,
}: {
  readonly resource: Resource.Resource;
  readonly me: string | undefined;
  readonly link: LinkOptions;
  readonly children?: ReactNode;
}) {
  return (
    <div className="flex min-w-0 flex-wrap items-baseline gap-x-2 gap-y-1">
      <Link
        {...link}
        data-row-link={rowLink["data-row-link"]}
        className={cn("max-w-full truncate font-medium", rowLink.className)}
      >
        {resource.name}
      </Link>
      <span className="truncate font-mono text-xs text-muted-foreground">{resource.id}</span>
      {children}
      {resource.ownerId === null ? (
        <Badge variant="secondary">Shared</Badge>
      ) : resource.ownerId === me ? null : (
        <Badge variant="outline">A member&apos;s</Badge>
      )}
    </div>
  );
}
