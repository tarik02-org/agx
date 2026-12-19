import * as SystemPrompt from "@agx-hub/domain/SystemPrompt";
import { useQuery } from "@tanstack/react-query";
import { createFileRoute, Link } from "@tanstack/react-router";
import * as Schema from "effect/Schema";
import { Archive, Trash2 } from "lucide-react";
import * as Api from "#/api/Api.ts";
import { runtime } from "#/api/runtime.ts";
import * as SystemPrompts from "#/api/SystemPrompts.ts";
import { useManages } from "#/components/config.tsx";
import { ConfirmDialog } from "#/components/confirm.tsx";
import { LoadAlert } from "#/components/errors.tsx";
import { EmptyState, ListSkeleton, rowClass, rowLink } from "#/components/list.tsx";
import { formatDate, PageHeader, pageTitle } from "#/components/page.tsx";
import { useSearchDialogs } from "#/components/route-dialog.tsx";
import { newestFirst } from "#/components/system-prompt-preview.tsx";
import { Button } from "#/components/ui/button.tsx";
import { Card } from "#/components/ui/card.tsx";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "#/components/ui/table.tsx";
import { cn } from "cn";

export const CapturedDialogs = Schema.Struct({
  /** The captured prompt whose deletion is being confirmed. */
  delete: Schema.optional(SystemPrompt.CapturedId),
});

export const Route = createFileRoute("/system-prompts/captured/")({
  head: () => ({ meta: [{ title: pageTitle("Captured default prompts") }] }),
  validateSearch: Schema.toStandardSchemaV1(CapturedDialogs),
  component: Captured,
});

function Captured() {
  const list = useQuery(Api.capturedPrompts);
  const manages = useManages();
  const dialogs = useSearchDialogs(CapturedDialogs);
  const search = Route.useSearch();
  const captured = (list.data ?? []).toSorted(newestFirst);
  const deleting = manages ? captured.find((candidate) => candidate.id === search.delete) : undefined;

  return (
    <>
      <PageHeader
        title="Captured default prompts"
        description="The default system prompts agx launchers captured, one per harness version and model, to preview system prompt edits against. agx hub keeps the most recent ones."
        crumbs={[{ label: "System prompts", link: { to: "/system-prompts" } }]}
      />
      <LoadAlert query={list} what="the captured prompts" className="mb-4" />
      {list.isPending ? <ListSkeleton rows={3} /> : null}
      {list.isSuccess && captured.length === 0 ? (
        <EmptyState
          icon={Archive}
          title="Nothing captured yet"
          description="agx launchers capture the default prompt of a harness version and model when they launch it with agx hub connected, and push it here."
        />
      ) : null}
      {captured.length === 0 ? null : (
        <Card className="py-0">
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead className="pl-4">Harness</TableHead>
                <TableHead>Model</TableHead>
                <TableHead className="text-right">Length</TableHead>
                <TableHead>Captured</TableHead>
                <TableHead className="w-0 pr-4" />
              </TableRow>
            </TableHeader>
            <TableBody>
              {captured.map((entry) => (
                <TableRow key={entry.id} className={rowClass}>
                  <TableCell className="pl-4">
                    <Link
                      to="/system-prompts/captured/$capturedId"
                      params={{ capturedId: entry.id }}
                      search={{}}
                      data-row-link={rowLink["data-row-link"]}
                      className={cn("font-medium", rowLink.className)}
                    >
                      {entry.harness}
                    </Link>
                    <span className="ml-2 font-mono text-xs text-muted-foreground">{entry.version}</span>
                  </TableCell>
                  <TableCell className="font-mono text-xs">{entry.model}</TableCell>
                  <TableCell className="text-right text-xs text-muted-foreground tabular-nums">
                    {entry.length.toLocaleString()} characters
                  </TableCell>
                  <TableCell className="text-xs">{formatDate(entry.capturedAt)}</TableCell>
                  <TableCell className="pr-4">
                    {manages ? (
                      <Button
                        size="icon-sm"
                        variant="ghost"
                        aria-label={`Delete ${entry.harness} ${entry.version} · ${entry.model}`}
                        onClick={() => dialogs.open({ delete: entry.id })}
                      >
                        <Trash2 />
                      </Button>
                    ) : null}
                  </TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        </Card>
      )}
      <ConfirmDialog
        value={deleting}
        onClose={dialogs.close}
        title={(entry) => `Delete the captured ${entry.harness} ${entry.version} prompt?`}
        description={(entry) =>
          `Previews can no longer use it until an agx launcher captures ${entry.harness} ${entry.version} with ${entry.model} again.`
        }
        confirmLabel="Delete"
        pendingLabel="Deleting…"
        errorTitle={() => "Could not delete the captured prompt"}
        onConfirm={(entry) => runtime.runPromise(SystemPrompts.removeCaptured(entry.id))}
        invalidates={[Api.keys.capturedPrompts]}
      />
    </>
  );
}
