import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { createRouter } from "@tanstack/react-router";
import * as Api from "./api/Api.ts";
import { routeTree } from "./routeTree.gen.ts";

export function getRouter() {
  const queryClient: QueryClient = new QueryClient({
    mutationCache: Api.mutationCache(() => queryClient),
    // A failed query stays failed until its alert's Retry: retrying it whenever a component using it mounts would
    // refetch in a loop while the shell and the page swap places.
    defaultOptions: { queries: { retry: false, retryOnMount: false, refetchOnWindowFocus: false } },
  });
  return createRouter({
    routeTree,
    context: { queryClient },
    defaultPreload: "intent",
    scrollRestoration: true,
    // Dialogs open through search params; keyed per history entry, each opening counted as a new page and scrolled
    // the one behind it to the top.
    getScrollRestorationKey: (location) => location.pathname,
    Wrap: ({ children }) => <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>,
  });
}

declare module "@tanstack/react-query" {
  interface Register {
    // Calls reject with the API's typed failure or a defect, not always an `Error`; see `ApiQuery`.
    defaultError: unknown;
  }
}
