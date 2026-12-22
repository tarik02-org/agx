import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Link, useNavigate, useRouterState } from "@tanstack/react-router";
import * as Predicate from "effect/Predicate";
import {
  Brain,
  Building2,
  ChevronLeft,
  ChevronRight,
  CircleUserRound,
  History,
  House,
  KeyRound,
  LogOut,
  Menu,
  MessageSquareText,
  Moon,
  Monitor,
  Package,
  Plug,
  ScrollText,
  Settings,
  ShieldCheck,
  SlidersHorizontal,
  Sun,
  Sparkles,
  Users,
  UsersRound,
} from "lucide-react";
import type { LucideIcon } from "lucide-react";
import { createContext, use, useEffect, useLayoutEffect, useMemo, useState } from "react";
import type { ReactNode } from "react";
import * as Api from "#/api/Api.ts";
import * as Auth from "#/api/Auth.ts";
import { runtime } from "#/api/runtime.ts";
import { useTeamMode } from "#/components/config.tsx";
import { LoadAlert } from "#/components/errors.tsx";
import { LogoMark, Wordmark } from "#/components/logo.tsx";
import { ThemeToggle, useToggleTheme } from "#/components/theme-toggle.tsx";
import { Button } from "#/components/ui/button.tsx";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "#/components/ui/dropdown-menu.tsx";
import { Sheet, SheetContent, SheetTitle, SheetTrigger } from "#/components/ui/sheet.tsx";
import { sidebarSetting, useStored } from "#/lib/local-storage.ts";
import { cn } from "cn";

/** Pages a signed-out visitor may see; the shell does not wrap them. */
const publicPaths = ["/sign-in", "/invite/", "/consent", "/bootstrap"];

export const isPublicPath = (pathname: string) => publicPaths.some((path) => pathname.startsWith(path));

type NavPath =
  | "/"
  | "/rules"
  | "/setup"
  | "/servers"
  | "/skills"
  | "/instructions"
  | "/prompts"
  | "/memory"
  | "/bundles"
  | "/connections"
  | "/approvals"
  | "/audit"
  | "/members"
  | "/teams"
  | "/access"
  | "/settings"
  | "/clients"
  | "/account";

interface NavItem {
  readonly to: NavPath;
  readonly label: string;
  readonly icon: LucideIcon;
}

const navFor = (
  teamMode: boolean,
  hasBundles: boolean,
): ReadonlyArray<{ readonly label: string | null; readonly items: ReadonlyArray<NavItem> }> => [
  {
    label: null,
    items: [
      { to: "/", label: "Home", icon: House },
      { to: "/rules", label: "Rules & Contexts", icon: SlidersHorizontal },
    ],
  },
  {
    label: "Catalog",
    items: [
      { to: "/servers", label: "MCP servers", icon: Plug },
      { to: "/skills", label: "Skills", icon: Sparkles },
      { to: "/instructions", label: "Instructions", icon: ScrollText },
      { to: "/prompts", label: "Prompts", icon: MessageSquareText },
      { to: "/memory", label: "Memory", icon: Brain },
      ...(teamMode || hasBundles ? [{ to: "/bundles" as const, label: "Bundles", icon: Package }] : []),
    ],
  },
  {
    label: "Activity",
    items: [
      { to: "/connections", label: "Connections", icon: KeyRound },
      { to: "/approvals", label: "Approvals", icon: ShieldCheck },
      { to: "/audit", label: "Tool calls", icon: History },
    ],
  },
  ...(teamMode
    ? [
        {
          label: "Organization",
          items: [
            { to: "/access" as const, label: "Who gets what", icon: Building2 },
            { to: "/members" as const, label: "Members", icon: Users },
            { to: "/teams" as const, label: "Teams", icon: UsersRound },
            { to: "/settings" as const, label: "Settings", icon: Settings },
          ],
        },
      ]
    : []),
  {
    label: "You",
    items: [
      { to: "/clients", label: "Clients", icon: Monitor },
      ...(teamMode ? [] : [{ to: "/settings" as const, label: "Settings", icon: Settings }]),
      { to: "/account", label: "Account", icon: CircleUserRound },
    ],
  },
];

/** A count beside a sidebar link, such as the approvals waiting for the user. */
function useCounts(): Partial<Record<NavPath, number>> {
  const approvals = useQuery({ ...Api.approvals, refetchInterval: 15_000 });
  const pending = approvals.data?.filter((approval) => approval.status === "pending").length ?? 0;
  return pending === 0 ? {} : { "/approvals": pending };
}

interface PageCanvas {
  readonly slot: HTMLElement | null;
  readonly setActive: (active: boolean) => void;
}

const PageCanvasContext = createContext<PageCanvas>({ slot: null, setActive: () => {} });

/**
 * The element a page portals a canvas into: it fills the window below the page's header, edge to edge, while the
 * calling component is mounted. Null until the shell has mounted it.
 */
export function usePageCanvas(): HTMLElement | null {
  const { slot, setActive } = use(PageCanvasContext);
  // Before paint, so the page doesn't render a frame in its scrolling layout first.
  useLayoutEffect(() => {
    setActive(true);
    return () => setActive(false);
  }, [setActive]);
  return slot;
}

/**
 * The sidebar's content: the organization, the pages, and the signed-in user. It fills its container, which
 * stays at full width even when collapsed: the sidebar clips it to its icon column, and the text fades, so collapsing
 * slides rather than reflows.
 */
function SidebarContent({
  onSignOut,
  onNavigate,
  collapsed = false,
}: {
  readonly onSignOut: () => void;
  readonly onNavigate?: () => void;
  readonly collapsed?: boolean;
}) {
  const me = useQuery(Api.me);
  const bundles = useQuery(Api.bundles);
  const teamMode = useTeamMode();
  const counts = useCounts();
  const theme = useToggleTheme();
  const nav = navFor(teamMode, (bundles.data?.length ?? 0) > 0);
  const fade = cn("transition-opacity duration-200", collapsed && "pointer-events-none opacity-0");
  return (
    <div className="flex h-full min-h-0 w-full flex-col">
      {/* Below `lg` the sheet's close button sits over the right end of this row. */}
      <Link to="/" className="flex h-14 shrink-0 items-center gap-2 pr-12 pl-4 lg:pr-4" onClick={onNavigate}>
        <LogoMark />
        <span className={cn("flex min-w-0 items-center gap-2", fade)}>
          <span className="font-semibold tracking-tight whitespace-nowrap">agx hub</span>
          {me.data === undefined || me.data.organization === null ? null : (
            <span className="min-w-0 truncate text-sm text-muted-foreground">· {me.data.organization.name}</span>
          )}
        </span>
      </Link>
      <nav className="min-h-0 flex-1 overflow-x-hidden overflow-y-auto px-2 py-2" aria-label="Pages">
        {nav.map((group) => (
          <div key={group.label ?? "top"} className="mb-3">
            {group.label === null ? null : (
              <div className={cn("px-3 pb-1 text-xs font-medium whitespace-nowrap text-muted-foreground", fade)}>
                {group.label}
              </div>
            )}
            <ul className="grid gap-0.5">
              {group.items.map((item) => (
                <li key={item.to}>
                  <Link
                    to={item.to}
                    search={{}}
                    onClick={onNavigate}
                    title={collapsed ? item.label : undefined}
                    className={cn(
                      "relative flex h-9 items-center gap-2.5 overflow-hidden rounded-md px-3 text-sm text-muted-foreground transition-[width,background-color,color] duration-200 ease-out hover:bg-accent hover:text-foreground lg:h-8 [&_svg]:size-4 [&_svg]:shrink-0",
                      // Shrinks to an icon tile with the sidebar, so the highlight isn't cut at its edge.
                      collapsed ? "w-10" : "w-full",
                    )}
                    activeProps={{ className: "bg-accent font-medium text-foreground!" }}
                    activeOptions={{ exact: item.to === "/", includeSearch: false }}
                  >
                    <item.icon />
                    <span className={cn("flex-1 whitespace-nowrap", fade)}>{item.label}</span>
                    {counts[item.to] === undefined ? null : (
                      <>
                        <span
                          className={cn(
                            "rounded-full bg-primary px-1.5 text-xs leading-5 font-medium text-primary-foreground",
                            fade,
                          )}
                        >
                          {counts[item.to]}
                        </span>
                        <span
                          className={cn(
                            "absolute top-1.5 left-7 size-2 rounded-full bg-primary transition-opacity duration-200",
                            !collapsed && "opacity-0",
                          )}
                        />
                      </>
                    )}
                  </Link>
                </li>
              ))}
            </ul>
          </div>
        ))}
      </nav>
      <div className="shrink-0 border-t p-2">
        <DropdownMenu>
          <DropdownMenuTrigger
            render={<button type="button" />}
            className={cn(
              "flex items-center gap-2.5 overflow-hidden rounded-md px-1.5 py-1.5 text-left transition-[width,background-color] duration-200 ease-out hover:bg-accent",
              collapsed ? "w-10" : "w-full",
            )}
            aria-label="Account menu"
          >
            <span className="flex size-7 shrink-0 items-center justify-center rounded-full bg-primary text-xs font-medium text-primary-foreground">
              {(me.data?.user.name ?? "?").slice(0, 1).toUpperCase()}
            </span>
            {me.data === undefined ? null : (
              <span className={cn("min-w-0 flex-1 text-sm leading-tight", fade)}>
                <span className="block truncate font-medium">{me.data.user.name}</span>
                <span className="block truncate text-xs text-muted-foreground">{me.data.user.email}</span>
              </span>
            )}
          </DropdownMenuTrigger>
          <DropdownMenuContent side="top" align="start" className="w-52">
            <DropdownMenuItem onClick={theme.toggle}>
              <Moon className="dark:hidden" />
              <Sun className="hidden dark:block" />
              {theme.dark ? "Light theme" : "Dark theme"}
            </DropdownMenuItem>
            <DropdownMenuItem onClick={onSignOut}>
              <LogOut />
              Sign out
            </DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>
      </div>
    </div>
  );
}

/** The signed-in app: the sidebar, the page, and a redirect to sign-in when the session is gone. */
export function AppShell({ children }: { readonly children: ReactNode }) {
  const me = useQuery(Api.me);
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const pathname = useRouterState({ select: (state) => state.location.pathname });
  const unauthorized = me.isError && Predicate.isTagged(me.error, "Unauthorized");
  // Below `lg` the sidebar is a sheet; whether it is open is not worth a history entry.
  const [menu, setMenu] = useState(false);
  const [sidebar, setSidebar] = useStored(sidebarSetting, "expanded");
  const collapsed = sidebar === "collapsed";
  const toggleSidebar = () => setSidebar(collapsed ? "expanded" : "collapsed");
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if ((event.ctrlKey || event.metaKey) && !event.altKey && !event.shiftKey && event.key.toLowerCase() === "b") {
        event.preventDefault();
        setSidebar(collapsed ? "expanded" : "collapsed");
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [collapsed, setSidebar]);
  const [canvasSlot, setCanvasSlot] = useState<HTMLElement | null>(null);
  const [canvas, setCanvas] = useState(false);
  const pageCanvas = useMemo(() => ({ slot: canvasSlot, setActive: setCanvas }), [canvasSlot]);

  useEffect(() => {
    if (unauthorized) {
      void navigate({ to: "/sign-in", search: { redirect: pathname } });
    }
  }, [unauthorized, navigate, pathname]);

  const signOut = () =>
    void runtime.runPromise(Auth.signOut()).then(() => {
      queryClient.clear();
      return navigate({ to: "/sign-in", search: {} });
    });

  if (me.isPending || unauthorized) {
    return (
      <div className="flex min-h-svh flex-col items-center justify-center gap-3" role="status">
        <LogoMark className="size-8 animate-pulse" />
        <span className="sr-only">Loading…</span>
      </div>
    );
  }
  return (
    <div className="flex min-h-svh flex-col lg:flex-row">
      <aside
        className={cn(
          "group/sidebar relative hidden shrink-0 border-r bg-sidebar transition-[width] duration-200 ease-out lg:block",
          collapsed ? "w-14" : "w-60",
        )}
      >
        <div className="sticky top-0 h-svh overflow-hidden">
          <div className="h-full w-60">
            <SidebarContent onSignOut={signOut} collapsed={collapsed} />
          </div>
        </div>
        <button
          type="button"
          onClick={toggleSidebar}
          aria-label={collapsed ? "Expand the sidebar" : "Collapse the sidebar"}
          title={`${collapsed ? "Expand" : "Collapse"} the sidebar (Ctrl+B)`}
          className="absolute top-4 -right-3 z-20 flex size-6 items-center justify-center rounded-full border bg-background text-muted-foreground opacity-0 shadow-xs transition-opacity group-hover/sidebar:opacity-100 hover:text-foreground focus-visible:opacity-100 [&_svg]:size-3.5"
        >
          {collapsed ? <ChevronRight /> : <ChevronLeft />}
        </button>
      </aside>
      <header className="sticky top-0 z-40 flex h-14 items-center gap-2 border-b bg-sidebar/95 px-3 backdrop-blur supports-backdrop-filter:bg-sidebar/80 lg:hidden">
        <Sheet open={menu} onOpenChange={setMenu}>
          <SheetTrigger render={<Button variant="ghost" size="icon" aria-label="Open the menu" />}>
            <Menu />
          </SheetTrigger>
          <SheetContent side="left" className="p-0">
            <SheetTitle className="sr-only">Menu</SheetTitle>
            <SidebarContent onSignOut={signOut} onNavigate={() => setMenu(false)} />
          </SheetContent>
        </Sheet>
        <Link to="/" className="flex min-w-0 items-center gap-2">
          <Wordmark />
          {me.data?.organization === null || me.data?.organization === undefined ? null : (
            <span className="min-w-0 truncate text-sm text-muted-foreground">· {me.data.organization.name}</span>
          )}
        </Link>
      </header>
      <main
        className={cn("min-w-0 flex-1", canvas && "flex h-[calc(100svh-3.5rem)] flex-col overflow-hidden lg:h-svh")}
      >
        <div
          className={cn(
            "mx-auto w-full max-w-5xl px-4 py-3 sm:px-6 lg:px-8 lg:py-4",
            canvas && "shrink-0 pb-0 lg:pb-0",
          )}
        >
          <LoadAlert query={me} what="your session" className="mb-6" />
          <PageCanvasContext value={pageCanvas}>{children}</PageCanvasContext>
        </div>
        <div ref={setCanvasSlot} className={cn("min-h-0 flex-1", !canvas && "hidden")} />
      </main>
    </div>
  );
}

/** The frame of the pages outside the app: sign-in, invitations, consent. */
export function PublicShell({ children }: { readonly children: ReactNode }) {
  return (
    <div className="flex min-h-svh flex-col items-center justify-center gap-6 bg-sidebar px-4 py-10">
      <Wordmark className="text-lg" markClassName="size-7" />
      <div className="w-full max-w-md">{children}</div>
      <ThemeToggle />
    </div>
  );
}
