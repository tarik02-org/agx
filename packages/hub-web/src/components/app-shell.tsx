import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Link, useNavigate, useRouterState } from "@tanstack/react-router";
import * as Predicate from "effect/Predicate";
import {
  Building2,
  CircleUserRound,
  History,
  House,
  KeyRound,
  LogOut,
  Menu,
  MessageSquareText,
  Monitor,
  Package,
  PanelLeftClose,
  PanelLeftOpen,
  Plug,
  ScrollText,
  Settings,
  ShieldCheck,
  SlidersHorizontal,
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
import { ThemeToggle } from "#/components/theme-toggle.tsx";
import { Button } from "#/components/ui/button.tsx";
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
      ...(teamMode || hasBundles ? [{ to: "/bundles" as const, label: "Bundles", icon: Package }] : []),
    ],
  },
  {
    label: "Activity",
    items: [
      ...(teamMode ? [{ to: "/connections" as const, label: "Sign-ins & credentials", icon: KeyRound }] : []),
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

/** The sidebar's content: the organization, the pages, and the signed-in user. */
function SidebarContent({
  onSignOut,
  onNavigate,
  collapsed = false,
  onToggleCollapsed,
}: {
  readonly onSignOut: () => void;
  readonly onNavigate?: () => void;
  readonly collapsed?: boolean;
  readonly onToggleCollapsed?: () => void;
}) {
  const me = useQuery(Api.me);
  const bundles = useQuery(Api.bundles);
  const teamMode = useTeamMode();
  const counts = useCounts();
  const nav = navFor(teamMode, (bundles.data?.length ?? 0) > 0);
  return (
    <div className="flex h-full min-h-0 flex-col">
      <div className={cn("flex h-14 shrink-0 items-center gap-1", collapsed ? "justify-center px-2" : "pr-2 pl-5")}>
        {collapsed ? null : (
          <Link to="/" className="flex min-w-0 flex-1 items-center gap-2" onClick={onNavigate}>
            <Wordmark />
            {me.data === undefined || me.data.organization === null ? null : (
              <span className="min-w-0 truncate text-sm text-muted-foreground">· {me.data.organization.name}</span>
            )}
          </Link>
        )}
        {onToggleCollapsed === undefined ? null : (
          <Button
            variant="ghost"
            size="icon-sm"
            aria-label={collapsed ? "Expand the sidebar" : "Collapse the sidebar"}
            title={collapsed ? "Expand the sidebar" : "Collapse the sidebar"}
            onClick={onToggleCollapsed}
          >
            {collapsed ? <PanelLeftOpen /> : <PanelLeftClose />}
          </Button>
        )}
      </div>
      <nav className={cn("min-h-0 flex-1 overflow-y-auto py-2", collapsed ? "px-2" : "px-3")} aria-label="Pages">
        {nav.map((group) => (
          <div key={group.label ?? "top"} className="mb-4">
            {group.label === null || collapsed ? null : (
              <div className="px-2 pb-1 text-xs font-medium text-muted-foreground">{group.label}</div>
            )}
            <ul className="grid gap-0.5">
              {group.items.map((item) => (
                <li key={item.to}>
                  <Link
                    to={item.to}
                    search={{}}
                    onClick={onNavigate}
                    title={collapsed ? item.label : undefined}
                    aria-label={collapsed ? item.label : undefined}
                    className={cn(
                      "relative flex h-9 items-center gap-2.5 rounded-md px-2 text-sm text-muted-foreground transition-colors hover:bg-accent hover:text-foreground lg:h-8 [&_svg]:size-4",
                      collapsed && "justify-center",
                    )}
                    activeProps={{ className: "bg-accent font-medium text-foreground!" }}
                    activeOptions={{ exact: item.to === "/", includeSearch: false }}
                  >
                    <item.icon />
                    {collapsed ? null : <span className="flex-1">{item.label}</span>}
                    {counts[item.to] === undefined ? null : collapsed ? (
                      <span className="absolute top-1 right-1 size-2 rounded-full bg-primary" />
                    ) : (
                      <span className="rounded-full bg-primary px-1.5 text-xs leading-5 font-medium text-primary-foreground">
                        {counts[item.to]}
                      </span>
                    )}
                  </Link>
                </li>
              ))}
            </ul>
          </div>
        ))}
      </nav>
      <div className={cn("flex shrink-0 items-center gap-2 border-t p-3", collapsed && "flex-col p-2")}>
        {collapsed ? null : me.data === undefined ? (
          <div className="flex-1" />
        ) : (
          <div className="min-w-0 flex-1 text-sm leading-tight">
            <div className="truncate font-medium">{me.data.user.name}</div>
            <div className="truncate text-xs text-muted-foreground">{me.data.user.email}</div>
          </div>
        )}
        <ThemeToggle />
        <Button variant="ghost" size="icon" aria-label="Sign out" title="Sign out" onClick={onSignOut}>
          <LogOut />
        </Button>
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
          "hidden shrink-0 border-r bg-sidebar transition-[width] duration-200 ease-out lg:block",
          collapsed ? "w-14" : "w-60",
        )}
      >
        <div className="sticky top-0 h-svh">
          <SidebarContent
            onSignOut={signOut}
            collapsed={collapsed}
            onToggleCollapsed={() => setSidebar(collapsed ? "expanded" : "collapsed")}
          />
        </div>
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
            "mx-auto w-full max-w-5xl px-4 py-4 sm:px-6 lg:px-8 lg:py-5",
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
