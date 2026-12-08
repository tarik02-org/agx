import { createFileRoute, Navigate } from "@tanstack/react-router";
import * as Schema from "effect/Schema";

/** The old address of Connections, which links in `get_context` of before still use. */
export const Route = createFileRoute("/credentials")({
  validateSearch: Schema.toStandardSchemaV1(
    Schema.Struct({
      connect: Schema.optional(Schema.String),
    }),
  ),
  component: function Credentials() {
    return <Navigate to="/connections" search={Route.useSearch()} replace />;
  },
});
