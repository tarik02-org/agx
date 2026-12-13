/**
 * The parts of the app's list pages: a toolbar with a search box, filters and a sort toggle (their values live in the
 * page's search parameters), a skeleton while the list loads, and an empty state for a list without entries.
 */
import { ArrowDownAZ, ArrowUpZA, Search, X } from "lucide-react";
import type { LucideIcon } from "lucide-react";
import { useRef, useState } from "react";
import type { ReactNode } from "react";
import { Button } from "#/components/ui/button.tsx";
import { Empty, EmptyContent, EmptyDescription, EmptyHeader, EmptyMedia, EmptyTitle } from "#/components/ui/empty.tsx";
import { Input } from "#/components/ui/input.tsx";
import { Skeleton } from "#/components/ui/skeleton.tsx";
import { Tooltip, TooltipContent, TooltipTrigger } from "#/components/ui/tooltip.tsx";
import { cn } from "cn";

/**
 * A search box over a search parameter. It keeps what is typed itself, so the caret does not wait for the URL, and
 * takes the parameter's value again when that changes from outside (a "clear filters" link).
 */
/**
 * A list row the whole of which opens what it shows: give its main link {@link rowLink}. The link's `::after` covers
 * the row; the row's other links, buttons and fields sit above it, so they keep working.
 */
export const rowClass =
  "relative transition-colors hover:bg-accent/40 has-[[data-row-link]:focus-visible]:bg-accent/40 [&_:is(a,button,input,select,textarea,label,summary,[role=button],[role=combobox],[tabindex]):not([data-row-link])]:relative [&_:is(a,button,input,select,textarea,label,summary,[role=button],[role=combobox],[tabindex]):not([data-row-link])]:z-10";

/** Props for a row's main link: see {@link rowClass}. */
export const rowLink = {
  "data-row-link": "",
  className: "after:absolute after:inset-0 after:content-[''] focus-visible:outline-none",
} as const;

export function SearchBox({
  value,
  onChange,
  placeholder,
}: {
  readonly value: string;
  readonly onChange: (value: string) => void;
  readonly placeholder: string;
}) {
  const [typed, setTyped] = useState(value);
  const [seen, setSeen] = useState(value);
  if (value !== seen) {
    setSeen(value);
    setTyped(value);
  }
  return (
    <div className="relative min-w-0 flex-1 sm:max-w-xs">
      <Search className="pointer-events-none absolute top-1/2 left-2.5 size-4 -translate-y-1/2 text-muted-foreground" />
      <Input
        type="search"
        aria-label={placeholder}
        placeholder={placeholder}
        className="pr-8 pl-8 [&::-webkit-search-cancel-button]:hidden"
        value={typed}
        onChange={(event) => {
          setTyped(event.target.value);
          setSeen(event.target.value);
          onChange(event.target.value);
        }}
      />
      {typed === "" ? null : (
        <Button
          type="button"
          size="icon-sm"
          variant="ghost"
          aria-label="Clear the search"
          className="absolute top-1/2 right-0.5 size-7 -translate-y-1/2"
          onClick={() => {
            setTyped("");
            setSeen("");
            onChange("");
          }}
        >
          <X />
        </Button>
      )}
    </div>
  );
}

type SortOrder = "asc" | "desc";

/** A list's search box, its filters (`children`) and the name sort. */
export function ListToolbar({
  query,
  onQuery,
  placeholder,
  sort,
  onSort,
  children,
}: {
  readonly query: string;
  readonly onQuery: (query: string) => void;
  readonly placeholder: string;
  readonly sort: SortOrder;
  readonly onSort: (sort: SortOrder) => void;
  readonly children?: ReactNode;
}) {
  return (
    <div className="mb-4 grid gap-3">
      <div className="flex items-center gap-2">
        <SearchBox value={query} onChange={onQuery} placeholder={placeholder} />
        <Button
          variant="outline"
          className="ml-auto"
          aria-label={sort === "asc" ? "Sorted by name, A to Z" : "Sorted by name, Z to A"}
          title="Sort by name"
          onClick={() => onSort(sort === "asc" ? "desc" : "asc")}
        >
          {sort === "asc" ? <ArrowDownAZ /> : <ArrowUpZA />}
          <span className="hidden sm:inline">Name</span>
        </Button>
      </div>
      {children}
    </div>
  );
}

/** Rows of placeholders while a list loads. */
export function ListSkeleton({ rows = 3, className }: { readonly rows?: number; readonly className?: string }) {
  return (
    <div
      className={cn("divide-y rounded-xl bg-card ring-1 ring-foreground/10", className)}
      role="status"
      aria-busy="true"
      aria-label="Loading"
    >
      {Array.from({ length: rows }, (_, index) => (
        <div key={index} className="grid gap-2 px-4 py-4">
          <Skeleton className="h-4 w-1/3" />
          <Skeleton className="h-3 w-2/3" />
        </div>
      ))}
    </div>
  );
}

/** What a page or a part of one shows while it has nothing: what would be here, and how to add the first one. */
export function EmptyState({
  icon: Icon,
  title,
  description,
  children,
  className,
}: {
  readonly icon: LucideIcon;
  readonly title: string;
  readonly description: ReactNode;
  readonly children?: ReactNode;
  readonly className?: string;
}) {
  return (
    <Empty className={cn("border py-12", className)}>
      <EmptyHeader>
        <EmptyMedia variant="icon">
          <Icon />
        </EmptyMedia>
        <EmptyTitle>
          <h2>{title}</h2>
        </EmptyTitle>
        <EmptyDescription>{description}</EmptyDescription>
      </EmptyHeader>
      {children === undefined ? null : <EmptyContent>{children}</EmptyContent>}
    </Empty>
  );
}

/** One line of text cut off with an ellipsis; hovering or focusing it shows the whole text, only when it is cut off. */
export function TruncatedText({ text, className }: { readonly text: string; readonly className?: string | undefined }) {
  const ref = useRef<HTMLSpanElement>(null);
  const [open, setOpen] = useState(false);
  return (
    <Tooltip
      open={open}
      onOpenChange={(next) =>
        setOpen(next && ref.current !== null && ref.current.scrollWidth > ref.current.clientWidth)
      }
    >
      <TooltipTrigger render={<span ref={ref} />} className={cn("block min-w-0 truncate", className)}>
        {text}
      </TooltipTrigger>
      <TooltipContent className="max-w-md break-words">{text}</TooltipContent>
    </Tooltip>
  );
}
