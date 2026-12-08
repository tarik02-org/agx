import { cn } from "#/lib/utils.ts";

/**
 * agx hub's mark: a bookmark (a place kept for you) with a hub point in it, on a rounded tile. It draws with the
 * theme's primary colours, so it flips with light and dark; `public/favicon.svg` is the same drawing.
 */
export function LogoMark({ className }: { readonly className?: string | undefined }) {
  return (
    <svg viewBox="0 0 32 32" aria-hidden="true" className={cn("size-6 shrink-0", className)}>
      <rect width="32" height="32" rx="8" className="fill-primary" />
      <path
        className="fill-primary-foreground"
        d="M10 7.5h12a1.5 1.5 0 0 1 1.5 1.5v15.6a.9.9 0 0 1-1.44.72L16 20.75l-6.06 4.57a.9.9 0 0 1-1.44-.72V9A1.5 1.5 0 0 1 10 7.5Z"
      />
      <circle cx="16" cy="13.5" r="2.25" className="fill-primary" />
    </svg>
  );
}

/** The mark with the name beside it. */
export function Wordmark({
  className,
  markClassName,
}: {
  readonly className?: string;
  readonly markClassName?: string;
}) {
  return (
    <span className={cn("inline-flex items-center gap-2", className)}>
      <LogoMark className={markClassName} />
      <span className="font-semibold tracking-tight">agx hub</span>
    </span>
  );
}
