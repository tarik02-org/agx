import { createFileRoute, useNavigate } from "@tanstack/react-router";
import * as Schema from "effect/Schema";
import { PageHeader, pageTitle } from "#/components/page.tsx";
import { ResourceEditor } from "#/components/resource-editor.tsx";
import { TurnOnSearch } from "#/components/turn-on.ts";
import { Card, CardContent } from "#/components/ui/card.tsx";

export const Route = createFileRoute("/instructions/new")({
  head: () => ({ meta: [{ title: pageTitle("Add instructions") }] }),
  validateSearch: Schema.toStandardSchemaV1(TurnOnSearch),
  component: New,
});

function New() {
  const navigate = useNavigate();
  const { setup } = Route.useSearch();
  return (
    <>
      <PageHeader
        title="Add instructions"
        description={
          setup === undefined
            ? "It is yours and on for you once added; share it later from its page."
            : "It is yours once added, and on for you where My setup was showing; share it later from its page."
        }
        crumbs={[{ label: "Instructions", link: { to: "/instructions" } }]}
      />
      <Card>
        <CardContent>
          <ResourceEditor
            kind="Instructions"
            resource={undefined}
            turnOnWhen={setup?.when}
            onSaved={(saved) =>
              setup === undefined
                ? navigate({ to: "/catalog/$resourceId", params: { resourceId: saved.id }, search: {} })
                : navigate({ to: "/setup", search: setup.page })
            }
          />
        </CardContent>
      </Card>
    </>
  );
}
