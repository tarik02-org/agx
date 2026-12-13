import type * as Rule from "@agx-hub/domain/Rule";
import type * as Approval from "@agx-hub/domain/Approval";
import { useMutation, useQuery } from "@tanstack/react-query";
import { createFileRoute } from "@tanstack/react-router";
import * as Match from "effect/Match";
import * as Schema from "effect/Schema";
import { Check, Clock, Infinity as Always, ShieldCheck, X } from "lucide-react";
import { useState } from "react";
import * as Api from "#/api/Api.ts";
import * as Approvals from "#/api/Approvals.ts";
import { runtime } from "#/api/runtime.ts";
import { SelectControl } from "#/components/choice.tsx";
import { LoadAlert } from "#/components/errors.tsx";
import { EmptyState, ListSkeleton } from "#/components/list.tsx";
import { formatDate, PageHeader, pageTitle } from "#/components/page.tsx";
import { Badge } from "#/components/ui/badge.tsx";
import { Button } from "#/components/ui/button.tsx";
import { Card } from "#/components/ui/card.tsx";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "#/components/ui/table.tsx";

const ApprovalsSearch = Schema.Struct({
  /** The approval a harness's error message linked to. */
  id: Schema.optional(Schema.String),
});

export const Route = createFileRoute("/approvals")({
  head: () => ({ meta: [{ title: pageTitle("Approvals") }] }),
  validateSearch: Schema.toStandardSchemaV1(ApprovalsSearch),
  component: ApprovalsPage,
});

const statusVariant = (approval: Approval.Approval) => {
  if (approval.status === "used" && approval.callStatus === "failed") {
    return "destructive" as const;
  }
  if (approval.status === "used" && approval.callStatus === "running") {
    return "secondary" as const;
  }
  return Match.value(approval.status).pipe(
    Match.when("pending", () => "default" as const),
    Match.when("approved", () => "secondary" as const),
    Match.when("denied", () => "destructive" as const),
    Match.whenOr("used", "expired", () => "outline" as const),
    Match.exhaustive,
  );
};

/**
 * A status in words. When a detached background call ran on an approval, shows whether it is still running, finished,
 * or failed.
 */
const statusLabel = (approval: Approval.Approval): string =>
  Match.value(approval.status).pipe(
    Match.when("approved", () => (approval.kind === "call" ? "approved, not used yet" : "approved")),
    Match.when("used", () =>
      Match.value(approval.callStatus).pipe(
        Match.when("running", () => "approved · running"),
        Match.when("failed", () => "approved · failed"),
        Match.orElse(() => "approved · done"),
      ),
    ),
    Match.orElse((status) => status),
  );

function ApprovalsPage() {
  const search = Route.useSearch();
  const approvals = useQuery({ ...Api.approvals, refetchInterval: 5000 });
  return (
    <>
      <PageHeader
        title="Approvals"
        description="What harnesses that cannot ask you themselves wait for: calls of ask-first tools and destructive changes, which detach after a short wait and run in the background once you approve them (allowed once or for the rest of that session); and access to resources on request, allowed for the session, for some hours or always where it was asked (as a rule of yours)."
      />
      <LoadAlert query={approvals} what="the approvals" className="mb-4" />
      {approvals.isPending ? <ListSkeleton /> : null}
      {approvals.data?.length === 0 ? (
        <EmptyState
          icon={ShieldCheck}
          title="Nothing has asked for approval"
          description="When a harness that cannot ask you itself calls an ask-first tool or asks for access, it waits here."
        />
      ) : null}
      {approvals.data === undefined || approvals.data.length === 0 ? null : (
        <Card className="py-0">
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead className="pl-4">What</TableHead>
                <TableHead>Client</TableHead>
                <TableHead>Asked</TableHead>
                <TableHead>Status</TableHead>
                <TableHead className="w-0" />
              </TableRow>
            </TableHeader>
            <TableBody>
              {approvals.data.map((approval) => (
                <ApprovalRow key={approval.id} approval={approval} highlighted={approval.id === search.id} />
              ))}
            </TableBody>
          </Table>
        </Card>
      )}
    </>
  );
}

/** Where a rule a grant writes applies, in words: `in /work/api`, `on laptop`. */
const placeText = (place: Rule.Conditions | null): string =>
  place === null
    ? "here"
    : place.path !== undefined
      ? `in ${place.path.join(", ")}`
      : place.gitRemote !== undefined
        ? `in ${place.gitRemote.join(", ")}`
        : place.signals !== undefined
          ? `on ${place.signals.map((signal) => signal.replace(/^client:/, "")).join(", ")}`
          : "everywhere";

const grantLabels: Readonly<Record<Approval.GrantKind, string>> = {
  once: "once",
  session: "for the session",
  hours: "for some hours",
  always: "always",
};

const hourChoices = [1, 4, 8, 24, 72].map((hours) => ({
  value: String(hours),
  label: hours === 1 ? "1 hour" : `${hours} hours`,
}));

function ApprovalRow({
  approval,
  highlighted,
}: {
  readonly approval: Approval.Approval;
  readonly highlighted: boolean;
}) {
  const [hours, setHours] = useState("8");
  const decide = useMutation({
    mutationFn: (payload: Approval.Decision) => runtime.runPromise(Approvals.decide(approval.id, payload)),
    // A grant may turn something on: the rules and selections shown elsewhere change with it.
    // Allowing access for some hours or always writes a rule.
    meta: {
      error: { title: "Could not record your decision" },
      invalidates: [Api.keys.approvals, Api.keys.rules, Api.keys.selection],
    },
  });
  const access = approval.kind === "access";
  const pending = approval.status === "pending" && !decide.isPending;
  return (
    <TableRow className={highlighted ? "bg-muted/60" : undefined}>
      <TableCell className="pl-4 whitespace-normal">
        <div className="font-medium">{approval.serverName}</div>
        {access ? (
          <div className="grid gap-1 text-sm">
            <span className="text-muted-foreground">
              asks for access
              {approval.connection === null || approval.connection === "default"
                ? ""
                : ` with connection ${approval.connection}`}
            </span>
            {approval.reason === null ? null : <blockquote className="border-l-2 pl-2">{approval.reason}</blockquote>}
          </div>
        ) : (
          <div className="font-mono text-xs text-muted-foreground">{approval.tool}</div>
        )}
        {approval.arguments === null ? null : (
          <>
            <pre className="mt-2 max-h-48 max-w-xl overflow-auto rounded-md bg-muted p-2 font-mono text-xs whitespace-pre-wrap break-all">
              {approval.arguments.text}
            </pre>
            {approval.arguments.truncated ? (
              <p className="mt-1 text-xs text-muted-foreground">The arguments are longer than shown.</p>
            ) : null}
          </>
        )}
      </TableCell>
      <TableCell>{approval.client.name}</TableCell>
      <TableCell className="text-sm text-muted-foreground">{formatDate(approval.createdAt)}</TableCell>
      <TableCell>
        <div className="flex flex-wrap gap-1">
          <Badge variant={statusVariant(approval)}>{statusLabel(approval)}</Badge>
          {approval.grant === null ? null : (
            <Badge variant="outline" className="font-normal">
              {grantLabels[approval.grant]}
            </Badge>
          )}
        </div>
      </TableCell>
      <TableCell className="pr-4">
        {approval.status !== "pending" ? null : access ? (
          <div className="grid justify-items-end gap-2">
            <div className="flex flex-wrap justify-end gap-2">
              <Button size="sm" disabled={!pending} onClick={() => decide.mutate({ approve: true, grant: "session" })}>
                <Check />
                This session
              </Button>
              <Button
                size="sm"
                variant="outline"
                disabled={!pending}
                title={`A rule of yours ${placeText(approval.place)}`}
                onClick={() => decide.mutate({ approve: true, grant: "always" })}
              >
                <Always />
                Always {placeText(approval.place)}
              </Button>
              <Button size="sm" variant="outline" disabled={!pending} onClick={() => decide.mutate({ approve: false })}>
                <X />
                Deny
              </Button>
            </div>
            <div className="flex items-center gap-2">
              <SelectControl
                aria-label="For how long"
                size="sm"
                className="w-28"
                value={hours}
                onValueChange={setHours}
                options={hourChoices}
              />
              <Button
                size="sm"
                variant="outline"
                disabled={!pending}
                title={`A rule of yours ${placeText(approval.place)} that expires`}
                onClick={() => decide.mutate({ approve: true, grant: "hours", hours: Number(hours) })}
              >
                <Clock />
                For {hours === "1" ? "1 hour" : `${hours} hours`} {placeText(approval.place)}
              </Button>
            </div>
          </div>
        ) : (
          <div className="flex justify-end gap-2">
            <Button size="sm" disabled={!pending} onClick={() => decide.mutate({ approve: true, grant: "once" })}>
              <Check />
              Once
            </Button>
            {approval.resourceId === null ? null : (
              <Button
                size="sm"
                variant="outline"
                disabled={!pending}
                title="This tool runs without asking for the rest of the session that asked"
                onClick={() => decide.mutate({ approve: true, grant: "session" })}
              >
                <Check />
                This session
              </Button>
            )}
            <Button size="sm" variant="outline" disabled={!pending} onClick={() => decide.mutate({ approve: false })}>
              <X />
              Deny
            </Button>
          </div>
        )}
      </TableCell>
    </TableRow>
  );
}
