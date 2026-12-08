import { createFileRoute, redirect } from "@tanstack/react-router";
import * as Schema from "effect/Schema";
import { ContextSearch } from "#/components/context-picker.tsx";

/** Explain merged into My setup (yourself) and Who gets what (another member); old links land on the right one. */
export const Route = createFileRoute("/explain")({
  validateSearch: Schema.toStandardSchemaV1(ContextSearch),
  beforeLoad: ({ search }) => {
    const { user, ...context } = search;
    if (user === undefined) {
      redirect({ to: "/setup", search: context, replace: true, throw: true });
    }
    redirect({ to: "/access", search: { tab: "person", user, ...context }, replace: true, throw: true });
  },
});
