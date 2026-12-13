import { Moon, Sun } from "lucide-react";
import { useTheme } from "next-themes";
import { flushSync } from "react-dom";
import { Button } from "#/components/ui/button.tsx";

/**
 * Flips between light and dark with a cross-fade where the browser has view transitions (and motion is welcome);
 * elsewhere it switches at once. The provider disables CSS transitions during the switch, so nothing animates twice.
 */
export function useToggleTheme() {
  const { resolvedTheme, setTheme } = useTheme();
  const dark = resolvedTheme === "dark";
  const toggle = () => {
    const next = dark ? "light" : "dark";
    const reduced = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    if (!("startViewTransition" in document) || reduced) {
      setTheme(next);
      return;
    }
    // The transition snapshots the page after the callback, so the class must be on <html> when it returns.
    document.startViewTransition(() => flushSync(() => setTheme(next)));
  };
  return { dark, toggle };
}

/**
 * Flips between light and dark; the first visit follows the system. Both icons render and CSS picks one, so the
 * prerendered shell (which cannot know the theme) hydrates without a mismatch.
 */
export function ThemeToggle() {
  const { toggle } = useToggleTheme();
  return (
    <Button variant="ghost" size="icon" aria-label="Toggle theme" title="Toggle theme" onClick={toggle}>
      <Moon className="dark:hidden" />
      <Sun className="hidden dark:block" />
    </Button>
  );
}
