import { Link } from "@tanstack/react-router";
import type { LinkOptions } from "@tanstack/react-router";
import * as DateTime from "effect/DateTime";
import { Fragment } from "react";
import type { ReactNode } from "react";
import {
  Breadcrumb,
  BreadcrumbItem,
  BreadcrumbLink,
  BreadcrumbList,
  BreadcrumbSeparator,
} from "#/components/ui/breadcrumb.tsx";
import { Skeleton } from "#/components/ui/skeleton.tsx";
import { Tooltip, TooltipContent, TooltipTrigger } from "#/components/ui/tooltip.tsx";
import { Info } from "lucide-react";

/** A page above the current one: what it is called, and where it is. */
interface Crumb {
  readonly label: ReactNode;
  readonly link: LinkOptions;
}

export function PageHeader({
  title,
  description,
  crumbs = [],
  beside,
  children,
}: {
  readonly title: string;
  readonly description?: ReactNode;
  /** The pages above this one, outermost first, shown over the title. */
  readonly crumbs?: ReadonlyArray<Crumb>;
  /** Shown on the title's line, after it: a page's tabs, say. */
  readonly beside?: ReactNode;
  readonly children?: ReactNode;
}) {
  return (
    <div className="mb-3 flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between sm:gap-4">
      <div className="min-w-0">
        {crumbs.length === 0 ? null : (
          <Breadcrumb className="mb-0.5 [&_ol]:text-xs">
            <BreadcrumbList className="break-all">
              {crumbs.map((crumb, index) => (
                <Fragment key={index}>
                  {index === 0 ? null : <BreadcrumbSeparator />}
                  <BreadcrumbItem>
                    <BreadcrumbLink render={<Link {...crumb.link} />}>{crumb.label}</BreadcrumbLink>
                  </BreadcrumbItem>
                </Fragment>
              ))}
            </BreadcrumbList>
          </Breadcrumb>
        )}
        <div className="flex flex-wrap items-center gap-x-1.5 gap-y-2">
          <h1 className="text-base leading-tight font-semibold tracking-tight break-words">{title}</h1>
          {/* What the page is for stays a hover away, so the header takes one line on every page. */}
          {description === undefined ? null : (
            <Tooltip>
              <TooltipTrigger
                render={<button type="button" aria-label={`About ${title}`} />}
                className="text-muted-foreground transition-colors hover:text-foreground"
              >
                <Info className="size-3.5" />
              </TooltipTrigger>
              <TooltipContent className="max-w-sm">{description}</TooltipContent>
            </Tooltip>
          )}
          {beside === undefined ? null : <div className="ml-3">{beside}</div>}
        </div>
      </div>
      {children === undefined ? null : <div className="flex shrink-0 flex-wrap gap-2">{children}</div>}
    </div>
  );
}

export const formatDate = (value: DateTime.DateTime): string =>
  DateTime.format(value, { dateStyle: "medium", timeStyle: "short" });

/** What a page or a part of one shows while its data loads: placeholder lines. */
export function Loading({ label = "Loading…" }: { readonly label?: string }) {
  return (
    <div className="grid gap-2.5 px-4 py-5" role="status" aria-busy="true">
      <span className="sr-only">{label}</span>
      <Skeleton className="h-4 w-2/5" />
      <Skeleton className="h-3 w-4/5" />
      <Skeleton className="h-3 w-3/5" />
    </div>
  );
}

/** A page's document title: what it shows, then the app. */
export const pageTitle = (title: string): string => `${title} · agx hub`;
