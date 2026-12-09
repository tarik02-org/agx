import { createFileRoute, useNavigate } from "@tanstack/react-router";
import * as Schema from "effect/Schema";
import { PageHeader, pageTitle } from "#/components/page.tsx";
import { ResourceEditor } from "#/components/resource-editor.tsx";
import { TurnOnSearch } from "#/components/turn-on.ts";
import { Card, CardContent } from "#/components/ui/card.tsx";

export const Route = createFileRoute("/prompts/new")({
  head: () => ({ meta: [{ title: pageTitle("Add a prompt") }] }),
  validateSearch: Schema.toStandardSchemaV1(TurnOnSearch),
  component: New,
});

function New() {
  const navigate = useNavigate();
  const { setup } = Route.useSearch();
  return (
    <>
      <PageHeader
        title="Add a prompt"
        description={
          setup === undefined
            ? "It is yours and on for you once added; share it later from its page."
            : "It is yours once added, and on for you where My setup was showing; share it later from its page."
        }
        crumbs={[{ label: "Prompts", link: { to: "/prompts" } }]}
      />
      <Card>
        <CardContent>
          <ResourceEditor
            kind="Prompt"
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
