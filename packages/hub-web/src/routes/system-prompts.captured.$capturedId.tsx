import * as SystemPrompt from "@agx-hub/domain/SystemPrompt";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { createFileRoute, useNavigate } from "@tanstack/react-router";
import * as Schema from "effect/Schema";
import { Trash2 } from "lucide-react";
import * as Api from "#/api/Api.ts";
import { runtime } from "#/api/runtime.ts";
import * as SystemPrompts from "#/api/SystemPrompts.ts";
import { useManages } from "#/components/config.tsx";
import { ConfirmDialog } from "#/components/confirm.tsx";
import { LoadAlert } from "#/components/errors.tsx";
import { CopyButton } from "#/components/copy-button.tsx";
import { CodeEditor } from "#/components/lazy-code.tsx";
import { formatDate, Loading, PageHeader, pageTitle } from "#/components/page.tsx";
import { useSearchDialogs } from "#/components/route-dialog.tsx";
import { Badge } from "#/components/ui/badge.tsx";
import { Button } from "#/components/ui/button.tsx";
import { Card } from "#/components/ui/card.tsx";
import { decodeParams } from "#/lib/route-params.ts";

const CapturedParams = Schema.Struct({ capturedId: SystemPrompt.CapturedId });

const ViewDialogs = Schema.Struct({
  delete: Schema.optional(Schema.Literal("captured")),
});

export const Route = createFileRoute("/system-prompts/captured/$capturedId")({
  params: { parse: decodeParams(CapturedParams) },
  head: () => ({ meta: [{ title: pageTitle("Captured default prompt") }] }),
  validateSearch: Schema.toStandardSchemaV1(ViewDialogs),
  component: CapturedView,
});

function CapturedView() {
  const { capturedId } = Route.useParams();
  const search = Route.useSearch();
  const captured = useQuery(Api.capturedPrompt(capturedId));
  const manages = useManages();
  const dialogs = useSearchDialogs(ViewDialogs);
  const goTo = useNavigate();
  const queryClient = useQueryClient();
  const entry = captured.data;

  return (
    <>
      <PageHeader
        title={entry === undefined ? "Captured default prompt" : `${entry.harness} ${entry.version}`}
        crumbs={[
          { label: "System prompts", link: { to: "/system-prompts" } },
          { label: "Captured defaults", link: { to: "/system-prompts/captured" } },
        ]}
        description={
          entry === undefined ? (
            "The default system prompt of one harness version and model, as an agx launcher captured it."
          ) : (
            <span className="flex flex-wrap items-center gap-2">
              <Badge variant="secondary" className="font-mono">
                {entry.model}
              </Badge>
              <span>
                Captured {formatDate(entry.capturedAt)} · {entry.length.toLocaleString()} characters
              </span>
              <span className="font-mono text-xs" title="SHA-256 of the text">
                {entry.digest.slice(0, 12)}
              </span>
            </span>
          )
        }
      >
        {entry === undefined ? null : <CopyButton text={entry.text} label="Copy text" />}
        {manages && entry !== undefined ? (
          <Button variant="ghost" onClick={() => dialogs.open({ delete: "captured" })}>
            <Trash2 />
            Delete
          </Button>
        ) : null}
      </PageHeader>
      <LoadAlert query={captured} what="the captured prompt" className="mb-4" />
      {captured.isPending ? <Loading /> : null}
      {entry === undefined ? null : (
        <Card className="min-w-0 gap-0 overflow-hidden py-0">
          <CodeEditor
            key={entry.id}
            path={`${entry.harness}-${entry.version}.md`}
            value={entry.text}
            readOnly
            className="min-h-64 rounded-none border-0"
          />
        </Card>
      )}
      <ConfirmDialog
        value={search.delete === "captured" && manages ? entry : undefined}
        onClose={dialogs.close}
        title={(shown) => `Delete the captured ${shown.harness} ${shown.version} prompt?`}
        description={(shown) =>
          `Previews can no longer use it. agx captures it again the next time it launches ${shown.harness} ${shown.version} with ${shown.model}.`
        }
        confirmLabel="Delete"
        pendingLabel="Deleting…"
        errorTitle={() => "Could not delete the captured prompt"}
        onConfirm={(shown) => runtime.runPromise(SystemPrompts.removeCaptured(shown.id))}
        // Away first: refreshing it while its page is open would show it missing.
        onDone={() =>
          void goTo({ to: "/system-prompts/captured", search: {} }).then(() =>
            queryClient.invalidateQueries({ queryKey: Api.keys.capturedPrompts }),
          )
        }
      />
    </>
  );
}
