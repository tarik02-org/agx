import { useMutation } from "@tanstack/react-query";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import { Check, CircleAlert, Copy } from "lucide-react";
import { useEffect } from "react";
import * as Api from "#/api/Api.ts";
import { Button } from "#/components/ui/button.tsx";

/** How long the button says it copied (or could not) before it reads as before. */
const shownFor = "2 seconds";

/**
 * Copies `text` to the clipboard. The button then says Copied, or Could not copy when the browser refuses (no
 * permission, not a secure page), for a moment; screen readers hear the same.
 */
export function CopyButton({
  text,
  label = "Copy",
  icon = false,
  variant = "outline",
  size,
  className,
}: {
  readonly text: string;
  readonly label?: string | undefined;
  /** Only the icon, with `label` as its accessible name. */
  readonly icon?: boolean | undefined;
  readonly variant?: "outline" | "ghost" | undefined;
  readonly size?: "default" | "sm" | "icon-sm" | undefined;
  readonly className?: string | undefined;
}) {
  const copy = useMutation({ mutationFn: () => navigator.clipboard.writeText(text) });
  const { isSuccess, isError, reset } = copy;
  useEffect(() => {
    if (!isSuccess && !isError) {
      return undefined;
    }
    const fiber = Api.runtime.runFork(Effect.sleep(shownFor).pipe(Effect.andThen(Effect.sync(reset))));
    return () => void Api.runtime.runFork(Fiber.interrupt(fiber));
  }, [isSuccess, isError, reset]);
  const status = isError ? "Could not copy" : isSuccess ? "Copied" : undefined;
  const Icon = isError ? CircleAlert : isSuccess ? Check : Copy;
  return (
    <>
      <Button
        type="button"
        variant={variant}
        size={size ?? (icon ? "icon-sm" : "default")}
        className={className}
        aria-label={icon ? label : undefined}
        title={icon ? (status ?? label) : undefined}
        disabled={copy.isPending}
        onClick={() => copy.mutate()}
      >
        <Icon />
        {icon ? null : (status ?? label)}
      </Button>
      <span className="sr-only" aria-live="polite">
        {status ?? ""}
      </span>
    </>
  );
}
