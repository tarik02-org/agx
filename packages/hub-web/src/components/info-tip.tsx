import { Info } from "lucide-react";
import type { ReactNode } from "react";
import { Tooltip, TooltipContent, TooltipTrigger } from "#/components/ui/tooltip.tsx";
import { cn } from "cn";

/**
 * Compact info icon whose tooltip holds explanatory copy beside a page title, dialog title, section heading, or field
 * label. Pass `ariaHidden` + `tabIndex={-1}` when paired with an `sr-only` description element so keyboard focus skips
 * the icon while screen readers still announce the text.
 */
export function InfoTip({
  children,
  label,
  ariaHidden = false,
  tabIndex,
  className,
}: {
  readonly children: ReactNode;
  readonly label?: string | undefined;
  readonly ariaHidden?: boolean | undefined;
  readonly tabIndex?: number | undefined;
  readonly className?: string | undefined;
}) {
  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <button
            type="button"
            aria-label={ariaHidden ? undefined : label}
            aria-hidden={ariaHidden || undefined}
            tabIndex={tabIndex}
          />
        }
        className={cn(
          "inline-flex shrink-0 items-center text-muted-foreground transition-colors hover:text-foreground",
          className,
        )}
      >
        <Info className="size-3.5" />
      </TooltipTrigger>
      <TooltipContent className="max-w-sm font-normal">{children}</TooltipContent>
    </Tooltip>
  );
}
