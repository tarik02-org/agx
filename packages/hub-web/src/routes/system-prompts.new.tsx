import { createFileRoute, useNavigate } from "@tanstack/react-router";
import * as Schema from "effect/Schema";
import { PageHeader, pageTitle } from "#/components/page.tsx";
import { ResourceEditor } from "#/components/resource-editor.tsx";
import { PreviewSearch } from "#/components/system-prompt-preview.tsx";
import { TurnOnSearch } from "#/components/turn-on.ts";
import { Card, CardContent } from "#/components/ui/card.tsx";

const NewSearch = Schema.Struct({ ...TurnOnSearch.fields, ...PreviewSearch.fields });

export const Route = createFileRoute("/system-prompts/new")({
  head: () => ({ meta: [{ title: pageTitle("Add a system prompt edit") }] }),
  validateSearch: Schema.toStandardSchemaV1(NewSearch),
  component: New,
});

function New() {
  const navigate = useNavigate();
  const routeNavigate = Route.useNavigate();
  const { setup, captured, others } = Route.useSearch();
  return (
    <>
      <PageHeader
        title="Add a system prompt edit"
        description={
          setup === undefined
            ? "agx launchers apply it to the harnesses they start. It is yours and on for you once added; share it later from its page."
            : "agx launchers apply it to the harnesses they start. It is yours once added, and on for you where My setup was showing."
        }
        crumbs={[{ label: "System prompts", link: { to: "/system-prompts" } }]}
      />
      <Card>
        <CardContent>
          <ResourceEditor
            kind="SystemPrompt"
            resource={undefined}
            turnOnWhen={setup?.when}
            preview={{
              search: { captured, others },
              onSearch: (patch) => void routeNavigate({ search: (prev) => ({ ...prev, ...patch }), replace: true }),
            }}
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
