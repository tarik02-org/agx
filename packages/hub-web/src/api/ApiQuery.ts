import { queryOptions } from "@tanstack/react-query";
import type { QueryKey } from "@tanstack/react-query";
import type * as Effect from "effect/Effect";
import type * as ManagedRuntime from "effect/ManagedRuntime";
import * as HubClient from "./HubClient.ts";

type Call<A, E> = (client: HubClient.HubClient["Service"]) => Effect.Effect<A, E>;

/**
 * Runs API calls on a runtime for TanStack Query. A call's promise resolves with its success and rejects with its
 * typed failure itself (or the defect), so components match on `_tag`; the query's abort signal interrupts the fiber.
 */
export const make = <R>(runtime: ManagedRuntime.ManagedRuntime<HubClient.HubClient | R, never>) => {
  const run = <A, E>(call: Call<A, E>, options?: { readonly signal?: AbortSignal | undefined }): Promise<A> =>
    runtime.runPromise(HubClient.HubClient.use(call), options);

  const options = <const K extends QueryKey, A, E>(queryKey: K, call: Call<A, E>) =>
    queryOptions({ queryKey, queryFn: ({ signal }) => run(call, { signal }) });

  return { run, options };
};
