import * as Resource from "@agx-hub/domain/Resource";
import { describe, expect, it } from "@effect/vitest";
import { MutationObserver, QueryClient } from "@tanstack/react-query";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Api from "../src/api/Api.ts";
import * as AuthClient from "../src/api/AuthClient.ts";
import type { ActionFailure } from "../src/components/errors.tsx";

/** The toasts the mutation cache shows and closes, kept by id. */
const recording = () => {
  const open = new Map<string, unknown>();
  const closed: Array<string> = [];
  let added = 0;
  const toaster: Api.Toaster = {
    add: (toast) => {
      added += 1;
      const id = `toast-${added}`;
      open.set(id, toast.title);
      return id;
    },
    close: (id) => {
      if (id !== undefined) {
        open.delete(id);
        closed.push(id);
      }
    },
  };
  const queryClient: QueryClient = new QueryClient({ mutationCache: Api.mutationCache(() => queryClient, toaster) });
  return { queryClient, open, closed };
};

/** A `useMutation` without React: one observer, whose `mutate` builds a new mutation each time. */
const action = (
  queryClient: QueryClient,
  error: ActionFailure,
  run: (name: string) => Promise<string> = (name) =>
    Promise.reject(new Resource.ResourceNotFound({ resourceId: name })),
) => new MutationObserver<string, unknown, string>(queryClient, { mutationFn: run, meta: { error } });

const settle = (observer: MutationObserver<string, unknown, string>, name: string) =>
  Effect.promise(() => observer.mutate(name).then(Option.some, () => Option.none<string>()));

describe("mutation cache failure toasts", () => {
  it.effect("shows one toast per failure, titled from the mutation's variables", () =>
    Effect.gen(function* () {
      const { queryClient, open } = recording();
      const save = action(queryClient, { title: (name: string) => `Could not save ${name}` });
      yield* settle(save, "acme");
      expect([...open.values()]).toEqual(["Could not save acme"]);
    }),
  );

  it.effect("closes an action's toast when it runs again, and keeps other actions' toasts", () =>
    Effect.gen(function* () {
      const { queryClient, open, closed } = recording();
      const save = action(queryClient, { title: "Could not save" });
      const remove = action(queryClient, { title: "Could not delete" });
      yield* settle(save, "acme");
      yield* settle(remove, "acme");
      expect([...open.values()]).toEqual(["Could not save", "Could not delete"]);
      yield* settle(save, "client-x");
      expect(closed).toEqual(["toast-1"]);
      expect([...open.values()]).toEqual(["Could not delete", "Could not save"]);
    }),
  );

  it.effect("closes the toast once the action is tried again and succeeds, also from a dialog opened anew", () =>
    Effect.gen(function* () {
      const { queryClient, open } = recording();
      yield* settle(action(queryClient, { title: "Could not save" }), "acme");
      expect(open.size).toBe(1);
      yield* settle(
        action(queryClient, { title: "Could not save" }, (name) => Promise.resolve(name)),
        "acme",
      );
      expect(open.size).toBe(0);
    }),
  );

  it.effect("shows no toast for a closed prompt or a failure a form field shows", () =>
    Effect.gen(function* () {
      const { queryClient, open } = recording();
      const prompt = action(queryClient, { title: "Could not add the passkey" }, () =>
        Promise.reject(
          new AuthClient.AuthClientError({
            operation: "addPasskey",
            description: "The prompt was closed",
            cancelled: true,
          }),
        ),
      );
      const create = action(queryClient, { title: "Could not save", fields: { ResourceNotFound: "id" } });
      yield* settle(prompt, "acme");
      yield* settle(create, "acme");
      expect(open.size).toBe(0);
    }),
  );
});
