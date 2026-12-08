import type { QueryClient } from "@tanstack/react-query";
import { createRootRouteWithContext, HeadContent, Link, Outlet, Scripts, useRouterState } from "@tanstack/react-router";
import { ThemeProvider } from "next-themes";
import type { ReactNode } from "react";
import { AppShell, isPublicPath, PublicShell } from "#/components/app-shell.tsx";
import { buttonVariants } from "#/components/ui/button.tsx";
import { Toaster } from "#/components/ui/toast.tsx";
import { cn } from "#/lib/utils.ts";
import appCss from "#/styles.css?url";

export const Route = createRootRouteWithContext<{ readonly queryClient: QueryClient }>()({
  head: () => ({
    meta: [
      // HTML requires the exact label `utf-8` here (validators reject `utf8`); the rule targets JS encoding APIs
      // oxlint-disable-next-line unicorn/text-encoding-identifier-case
      { charSet: "utf-8" },
      { name: "viewport", content: "width=device-width, initial-scale=1" },
      { title: "agx hub" },
      {
        name: "description",
        content: "One MCP endpoint for every coding agent: servers, skills, instructions and prompts.",
      },
      { name: "theme-color", content: "#fafafa", media: "(prefers-color-scheme: light)" },
      { name: "theme-color", content: "#171717", media: "(prefers-color-scheme: dark)" },
    ],
    links: [
      { rel: "stylesheet", href: appCss },
      { rel: "icon", href: "/favicon.svg", type: "image/svg+xml" },
    ],
  }),
  shellComponent: RootDocument,
  component: RootComponent,
  notFoundComponent: NotFound,
});

function NotFound() {
  return (
    <div className="grid justify-items-start gap-3 py-16">
      <h1 className="text-xl font-semibold tracking-tight">Page not found</h1>
      <p className="text-sm text-muted-foreground">There is no page at this address.</p>
      <Link to="/" className={cn(buttonVariants({ variant: "outline" }))}>
        Back to the overview
      </Link>
    </div>
  );
}

function RootDocument({ children }: { readonly children: ReactNode }) {
  return (
    // next-themes sets the theme class on <html> before React hydrates
    <html lang="en" suppressHydrationWarning>
      <head>
        <HeadContent />
      </head>
      <body>
        <ThemeProvider attribute="class" defaultTheme="system" enableSystem disableTransitionOnChange>
          <Toaster>{children}</Toaster>
        </ThemeProvider>
        <Scripts />
      </body>
    </html>
  );
}

function RootComponent() {
  const pathname = useRouterState({ select: (state) => state.location.pathname });
  return isPublicPath(pathname) ? (
    <PublicShell>
      <Outlet />
    </PublicShell>
  ) : (
    <AppShell>
      <Outlet />
    </AppShell>
  );
}
