import { Moon, Sun } from "lucide-react";
import { useTheme } from "next-themes";
import { Button } from "#/components/ui/button.tsx";

/**
 * Flips between light and dark; the first visit follows the system. Both icons render and CSS picks one, so the
 * prerendered shell (which cannot know the theme) hydrates without a mismatch.
 */
export function ThemeToggle() {
  const { resolvedTheme, setTheme } = useTheme();
  return (
    <Button
      variant="ghost"
      size="icon"
      aria-label="Toggle theme"
      title="Toggle theme"
      onClick={() => setTheme(resolvedTheme === "dark" ? "light" : "dark")}
    >
      <Moon className="dark:hidden" />
      <Sun className="hidden dark:block" />
    </Button>
  );
}
