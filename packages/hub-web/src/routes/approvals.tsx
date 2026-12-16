import type * as Approval from "@agx-hub/domain/Approval";
import type * as Rule from "@agx-hub/domain/Rule";
import { useMutation, useQuery } from "@tanstack/react-query";
import { createFileRoute } from "@tanstack/react-router";
import * as Match from "effect/Match";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as Schema from "effect/Schema";
import {
  Check,
  ChevronRight,
  Clock,
  Code2,
  Infinity as Always,
  KeyRound,
  List,
  ShieldCheck,
  Terminal,
  X,
} from "lucide-react";
import { useState } from "react";
import * as Api from "#/api/Api.ts";
import * as Approvals from "#/api/Approvals.ts";
import { runtime } from "#/api/runtime.ts";
import { SelectControl } from "#/components/choice.tsx";
import { CopyButton } from "#/components/copy-button.tsx";
import { LoadAlert } from "#/components/errors.tsx";
import { EmptyState, ListSkeleton } from "#/components/list.tsx";
import { formatDate, PageHeader, pageTitle } from "#/components/page.tsx";
import { Badge } from "#/components/ui/badge.tsx";
import { Button } from "#/components/ui/button.tsx";
import { Card, CardContent, CardHeader } from "#/components/ui/card.tsx";
import { cn } from "cn";

const ApprovalsSearch = Schema.Struct({
  /** The approval a harness's error message linked to. */
  id: Schema.optional(Schema.String),
});

export const Route = createFileRoute("/approvals")({
  head: () => ({ meta: [{ title: pageTitle("Approvals") }] }),
  validateSearch: Schema.toStandardSchemaV1(ApprovalsSearch),
  component: ApprovalsPage,
});

const decodeJsonObject = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Record(Schema.String, Schema.Json)));
const encodePrettyJson = Schema.encodeOption(Schema.fromJsonString(Schema.Json, { space: 2 }));
const ChangeSummary = Schema.Struct({
  op: Schema.optionalKey(Schema.String),
  id: Schema.optionalKey(Schema.String),
  name: Schema.optionalKey(Schema.String),
});
const decodeChangeSummary = Schema.decodeUnknownOption(ChangeSummary);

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

const statusToneClass = (approval: Approval.Approval): string | undefined => {
  if (approval.status === "used" && approval.callStatus === "completed") {
    return "border-emerald-500/35 text-emerald-700 dark:text-emerald-400";
  }
  if (approval.status === "used" && approval.callStatus === null) {
    return "border-emerald-500/35 text-emerald-700 dark:text-emerald-400";
  }
  if (approval.status === "expired") {
    return "text-muted-foreground";
  }
  return undefined;
};

/**
 * A status in words. When a detached background call ran on an approval, shows whether it is still running, finished,
 * or failed.
 */
const statusLabel = (approval: Approval.Approval): string =>
  Match.value(approval.status).pipe(
    Match.when("approved", () => (approval.kind === "call" ? "approved, unused" : "approved")),
    Match.when("used", () =>
      Match.value(approval.callStatus).pipe(
        Match.when("running", () => "running"),
        Match.when("failed", () => "failed"),
        Match.orElse(() => "approved"),
      ),
    ),
    Match.orElse((status) => status),
  );

/** Keys prioritized first when building a compact 1-line summary of call arguments. */
const priorityKeys = new Set([
  "target",
  "description",
  "reason",
  "changes",
  "op",
  "action",
  "id",
  "name",
  "path",
  "url",
  "command",
  "query",
  "channel",
]);

/** Keys that typically carry long opaque blobs (public keys, tokens, payloads) — sorted last in summaries. */
const lowPriorityKeys = new Set(["recipient", "publicKey", "public_key", "key", "signature", "payload", "body"]);

const isOpaqueBlob = (value: string): boolean => value.length > 64 && !/\s/.test(value.trim());

const clipText = (text: string, max: number): string => {
  const singleLine = text.replaceAll(/\s+/g, " ").trim();
  if (singleLine.length <= max) {
    return singleLine;
  }
  if (isOpaqueBlob(singleLine)) {
    const head = Math.max(8, Math.floor((max - 1) / 2));
    const tail = Math.max(6, max - 1 - head);
    return `${singleLine.slice(0, head)}…${singleLine.slice(-tail)}`;
  }
  return `${singleLine.slice(0, max - 1).trimEnd()}…`;
};

const summarizeChangeItem = (item: Schema.Json): string | undefined =>
  Option.match(decodeChangeSummary(item), {
    onNone: () => undefined,
    onSome: (parsed) => {
      const target = parsed.id ?? parsed.name;
      if (parsed.op !== undefined && target !== undefined) {
        return `${parsed.op} ${target}`;
      }
      return parsed.op ?? target;
    },
  });

const summarizeValue = (value: Schema.Json): string => {
  if (Predicate.isString(value)) {
    return clipText(value, isOpaqueBlob(value) ? 24 : 56);
  }
  if (Predicate.isNumber(value) || Predicate.isBoolean(value)) {
    return String(value);
  }
  if (value === null) {
    return "null";
  }
  if (Array.isArray(value)) {
    if (value.length === 0) {
      return "[]";
    }
    const labels = value.map(summarizeChangeItem).filter((label): label is string => label !== undefined);
    if (labels.length === value.length) {
      const shown = labels.slice(0, 2).join(", ");
      return labels.length > 2 ? `${shown} +${labels.length - 2}` : shown;
    }
    return `[${value.length} item${value.length === 1 ? "" : "s"}]`;
  }
  const keys = Object.keys(value);
  return keys.length === 0 ? "{}" : `{${keys.slice(0, 3).join(", ")}${keys.length > 3 ? ", …" : ""}}`;
};

const entryPriority = (key: string, value: Schema.Json): number => {
  if (priorityKeys.has(key)) {
    return 0;
  }
  if (lowPriorityKeys.has(key) || (Predicate.isString(value) && isOpaqueBlob(value))) {
    return 2;
  }
  return 1;
};

/**
 * Extracts a short, human-readable 1-line summary of `arguments.text`, falling back to regex extraction if the JSON
 * preview was truncated mid-object.
 */
const summarizeArguments = (args: Approval.ArgumentsPreview): string => {
  const parsed = decodeJsonObject(args.text);
  if (Option.isSome(parsed)) {
    const entries = Object.entries(parsed.value).toSorted(
      ([keyA, valA], [keyB, valB]) => entryPriority(keyA, valA) - entryPriority(keyB, valB),
    );
    if (entries.length === 0) {
      return "{}";
    }
    return entries
      .slice(0, 3)
      .map(([key, value]) => `${key}: ${summarizeValue(value)}`)
      .join(" · ");
  }
  // Truncated JSON fallback: pull top-level `"key": "value"` / `"key": 123` pairs.
  const pairs: Array<readonly [string, string]> = [];
  for (const match of args.text.matchAll(
    /"([A-Za-z0-9_.-]+)"\s*:\s*(?:"((?:[^"\\]|\\.)*)"|(-?\d+(?:\.\d+)?|true|false))/g,
  )) {
    const key = match[1];
    const raw = match[2] ?? match[3];
    if (key !== undefined && raw !== undefined && !lowPriorityKeys.has(key)) {
      pairs.push([key, clipText(raw, isOpaqueBlob(raw) ? 24 : 56)]);
    }
    if (pairs.length >= 3) {
      break;
    }
  }
  if (pairs.length > 0) {
    return pairs.map(([key, value]) => `${key}: ${value}`).join(" · ");
  }
  return clipText(args.text, 90);
};

function ApprovalsPage() {
  const search = Route.useSearch();
  const approvals = useQuery({ ...Api.approvals, refetchInterval: 5000 });
  const all = approvals.data ?? [];
  const pending = all.filter((approval) => approval.status === "pending");
  const history = all.filter((approval) => approval.status !== "pending");

  return (
    <>
      <PageHeader
        title="Approvals"
        description="What harnesses that cannot ask you themselves wait for: calls of ask-first tools and destructive changes, which detach after a short wait and run in the background once you approve them (allowed once or for the rest of that session); and access to resources on request, allowed for the session, for some hours or always where it was asked (as a rule of yours)."
      />
      <LoadAlert query={approvals} what="the approvals" className="mb-4" />
      {approvals.isPending ? <ListSkeleton /> : null}
      {approvals.isSuccess && all.length === 0 ? (
        <EmptyState
          icon={ShieldCheck}
          title="Nothing has asked for approval"
          description="When a harness that cannot ask you itself calls an ask-first tool or asks for access, it waits here."
        />
      ) : null}

      <div className="grid gap-6">
        {pending.length === 0 ? null : (
          <section aria-labelledby="pending-approvals" className="grid gap-3">
            <div className="flex items-center gap-2">
              <h2 id="pending-approvals" className="text-sm font-medium text-muted-foreground">
                Waiting for you
              </h2>
              <Badge variant="default" className="h-5 px-1.5 text-xs tabular-nums">
                {pending.length}
              </Badge>
            </div>
            <div className="grid gap-3">
              {pending.map((approval) => (
                <PendingApprovalCard key={approval.id} approval={approval} highlighted={approval.id === search.id} />
              ))}
            </div>
          </section>
        )}

        {history.length === 0 ? null : (
          <section aria-labelledby="approval-history" className="grid gap-3">
            {pending.length === 0 ? null : (
              <h2 id="approval-history" className="text-sm font-medium text-muted-foreground">
                History
              </h2>
            )}
            <Card className="gap-0 divide-y py-0">
              {history.map((approval) => (
                <HistoryApprovalRow key={approval.id} approval={approval} highlighted={approval.id === search.id} />
              ))}
            </Card>
          </section>
        )}
      </div>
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
  session: "session",
  hours: "timed",
  always: "always",
};

const hourChoices = [1, 4, 8, 24, 72].map((hours) => ({
  value: String(hours),
  label: hours === 1 ? "1 hour" : `${hours} hours`,
}));

function PendingApprovalCard({
  approval,
  highlighted,
}: {
  readonly approval: Approval.Approval;
  readonly highlighted: boolean;
}) {
  const [hours, setHours] = useState("8");
  const decide = useMutation({
    mutationFn: (payload: Approval.Decision) => runtime.runPromise(Approvals.decide(approval.id, payload)),
    meta: {
      error: { title: "Could not record your decision" },
      invalidates: [Api.keys.approvals, Api.keys.rules, Api.keys.selection],
    },
  });
  const access = approval.kind === "access";
  const actionable = !decide.isPending;

  return (
    <Card className={cn("gap-0 py-0", highlighted ? "ring-2 ring-primary/50" : "ring-primary/25")}>
      <CardHeader className="flex flex-wrap items-center justify-between gap-x-4 gap-y-1.5 border-b py-3">
        <div className="flex min-w-0 items-center gap-2">
          <span className="flex size-7 shrink-0 items-center justify-center rounded-md bg-muted text-muted-foreground [&_svg]:size-3.5">
            {access ? <KeyRound /> : <Terminal />}
          </span>
          <div className="flex min-w-0 flex-wrap items-baseline gap-x-1.5 gap-y-0.5">
            <span className="font-medium">{approval.serverName}</span>
            {access ? (
              <Badge variant="outline" className="h-5 font-normal">
                access
                {approval.connection === null || approval.connection === "default" ? "" : ` · @${approval.connection}`}
              </Badge>
            ) : (
              <>
                <span className="text-muted-foreground">/</span>
                <span className="font-mono text-xs text-muted-foreground">{approval.tool}</span>
              </>
            )}
          </div>
        </div>
        <div className="flex shrink-0 items-center gap-2.5 text-xs text-muted-foreground">
          <span>{approval.client.name}</span>
          <span aria-hidden>·</span>
          <span className="tabular-nums">{formatDate(approval.createdAt)}</span>
        </div>
      </CardHeader>

      <CardContent className="grid gap-3 py-3">
        {access ? (
          <div className="grid gap-1.5 text-sm">
            <p className="text-muted-foreground">
              Requests access {placeText(approval.place)}
              {approval.connection === null || approval.connection === "default"
                ? "."
                : ` with connection @${approval.connection}.`}
            </p>
            {approval.reason === null ? null : (
              <blockquote className="border-l-2 pl-3 text-sm text-foreground">{approval.reason}</blockquote>
            )}
          </div>
        ) : null}

        {approval.arguments === null ? null : <ArgumentsViewer args={approval.arguments} />}
      </CardContent>

      <div className="flex flex-wrap items-center justify-between gap-2 border-t bg-muted/30 px-4 py-2.5">
        {access ? (
          <>
            <div className="flex flex-wrap items-center gap-2">
              <Button
                size="sm"
                disabled={!actionable}
                onClick={() => decide.mutate({ approve: true, grant: "session" })}
              >
                <Check />
                This session
              </Button>
              <Button
                size="sm"
                variant="outline"
                disabled={!actionable}
                title={`A rule of yours ${placeText(approval.place)}`}
                onClick={() => decide.mutate({ approve: true, grant: "always" })}
              >
                <Always />
                Always {placeText(approval.place)}
              </Button>
              <div className="flex items-center gap-1.5">
                <SelectControl
                  aria-label="For how long"
                  size="sm"
                  className="w-24"
                  value={hours}
                  onValueChange={setHours}
                  options={hourChoices}
                />
                <Button
                  size="sm"
                  variant="outline"
                  disabled={!actionable}
                  title={`A rule of yours ${placeText(approval.place)} that expires`}
                  onClick={() => decide.mutate({ approve: true, grant: "hours", hours: Number(hours) })}
                >
                  <Clock />
                  Allow
                </Button>
              </div>
            </div>
            <Button size="sm" variant="ghost" disabled={!actionable} onClick={() => decide.mutate({ approve: false })}>
              <X />
              Deny
            </Button>
          </>
        ) : (
          <>
            <div className="flex flex-wrap items-center gap-2">
              <Button size="sm" disabled={!actionable} onClick={() => decide.mutate({ approve: true, grant: "once" })}>
                <Check />
                Approve once
              </Button>
              {approval.resourceId === null ? null : (
                <Button
                  size="sm"
                  variant="outline"
                  disabled={!actionable}
                  title="This tool runs without asking for the rest of the session that asked"
                  onClick={() => decide.mutate({ approve: true, grant: "session" })}
                >
                  <Check />
                  This session
                </Button>
              )}
            </div>
            <Button size="sm" variant="ghost" disabled={!actionable} onClick={() => decide.mutate({ approve: false })}>
              <X />
              Deny
            </Button>
          </>
        )}
      </div>
    </Card>
  );
}

function HistoryApprovalRow({
  approval,
  highlighted,
}: {
  readonly approval: Approval.Approval;
  readonly highlighted: boolean;
}) {
  const access = approval.kind === "access";
  const hasDetail = approval.arguments !== null || approval.reason !== null || approval.place !== null;
  const [expanded, setExpanded] = useState(highlighted);

  const summary = access
    ? (approval.reason ??
      `Access ${placeText(approval.place)}${
        approval.connection === null || approval.connection === "default" ? "" : ` · @${approval.connection}`
      }`)
    : approval.arguments === null
      ? null
      : summarizeArguments(approval.arguments);

  const content = (
    <div className="flex w-full items-center gap-3 px-3.5 py-2.5 text-left">
      <span className="flex size-4 shrink-0 items-center justify-center text-muted-foreground">
        {hasDetail ? (
          <ChevronRight className={cn("size-3.5 transition-transform duration-150", expanded && "rotate-90")} />
        ) : null}
      </span>

      <div className="min-w-0 flex-1">
        <div className="flex min-w-0 items-baseline gap-1.5">
          <span className="shrink-0 text-sm font-medium text-foreground">{approval.serverName}</span>
          {access ? (
            <Badge variant="outline" className="h-4 px-1.5 text-[11px] font-normal">
              access
              {approval.connection === null || approval.connection === "default" ? "" : ` · @${approval.connection}`}
            </Badge>
          ) : (
            <>
              <span className="text-xs text-muted-foreground">/</span>
              <span className="truncate font-mono text-xs text-muted-foreground">{approval.tool}</span>
            </>
          )}
        </div>
        {summary === null ? null : (
          <p className="mt-0.5 truncate font-mono text-xs text-muted-foreground/85">{summary}</p>
        )}
      </div>

      <div className="flex shrink-0 items-center gap-3">
        <span className="hidden text-xs text-muted-foreground sm:inline">{approval.client.name}</span>
        <span className="hidden text-xs text-muted-foreground tabular-nums md:inline">
          {formatDate(approval.createdAt)}
        </span>
        <div className="flex items-center gap-1.5">
          <Badge variant={statusVariant(approval)} className={statusToneClass(approval)}>
            {statusLabel(approval)}
          </Badge>
          {approval.grant === null ? null : (
            <Badge variant="outline" className="font-normal text-muted-foreground">
              {grantLabels[approval.grant]}
            </Badge>
          )}
        </div>
      </div>
    </div>
  );

  return (
    <div className={cn(highlighted && "bg-muted/40")}>
      {hasDetail ? (
        <button
          type="button"
          aria-expanded={expanded}
          onClick={() => setExpanded((current) => !current)}
          className="block w-full transition-colors hover:bg-muted/35"
        >
          {content}
        </button>
      ) : (
        content
      )}

      {expanded && hasDetail ? (
        <div className="grid gap-2.5 border-t bg-muted/20 px-4 py-3 pl-10.5">
          <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-muted-foreground md:hidden">
            <span>Client: {approval.client.name}</span>
            <span className="tabular-nums">Asked: {formatDate(approval.createdAt)}</span>
          </div>
          {access ? (
            <div className="grid gap-1.5 text-sm">
              {approval.place === null ? null : (
                <div className="text-xs text-muted-foreground">Scope: {placeText(approval.place)}</div>
              )}
              {approval.reason === null ? null : (
                <blockquote className="border-l-2 pl-2.5 text-xs text-foreground">{approval.reason}</blockquote>
              )}
            </div>
          ) : null}
          {approval.arguments === null ? null : <ArgumentsViewer args={approval.arguments} />}
        </div>
      ) : null}
    </div>
  );
}

function ArgumentsViewer({ args }: { readonly args: Approval.ArgumentsPreview }) {
  const parsed = decodeJsonObject(args.text);
  const canFormat = Option.isSome(parsed) && Object.keys(parsed.value).length > 0;
  const [rawMode, setRawMode] = useState(false);
  const showRaw = rawMode || !canFormat;

  return (
    <div className="overflow-hidden rounded-lg border bg-background/60">
      <div className="flex items-center justify-between gap-2 border-b bg-muted/30 px-2.5 py-1">
        <div className="flex items-center gap-1.5 text-[11px] font-medium text-muted-foreground">
          <span>Arguments</span>
          {args.truncated ? (
            <Badge variant="outline" className="h-4 px-1.5 text-[10px] font-normal">
              truncated
            </Badge>
          ) : null}
        </div>
        <div className="flex items-center gap-1">
          {canFormat ? (
            <Button
              type="button"
              variant="ghost"
              size="sm"
              className="h-6 px-2 text-xs text-muted-foreground"
              onClick={() => setRawMode((current) => !current)}
            >
              {showRaw ? <List className="size-3" /> : <Code2 className="size-3" />}
              {showRaw ? "Fields" : "JSON"}
            </Button>
          ) : null}
          <CopyButton text={args.text} variant="ghost" size="sm" className="h-6 px-2 text-xs text-muted-foreground" />
        </div>
      </div>

      {showRaw ? (
        <pre className="max-h-56 overflow-auto p-2.5 font-mono text-xs leading-relaxed whitespace-pre-wrap break-all text-foreground/90">
          {args.text}
        </pre>
      ) : (
        <dl className="divide-y text-xs">
          {Object.entries(parsed.value).map(([key, value]) => (
            <div key={key} className="grid gap-1 px-2.5 py-2 sm:grid-cols-[minmax(96px,150px)_minmax(0,1fr)] sm:gap-3">
              <dt className="truncate font-mono text-muted-foreground" title={key}>
                {key}
              </dt>
              <dd className="min-w-0">
                <ArgumentValue value={value} />
              </dd>
            </div>
          ))}
        </dl>
      )}
    </div>
  );
}

function ArgumentValue({ value }: { readonly value: Schema.Json }) {
  const [expanded, setExpanded] = useState(false);

  if (Predicate.isString(value)) {
    const longOpaque = isOpaqueBlob(value) && value.length > 120;
    const longMultiline = value.length > 320;
    if (longOpaque || longMultiline) {
      return (
        <div className="grid gap-1">
          <div
            className={cn(
              "font-mono text-xs text-foreground/90",
              longOpaque ? "break-all" : "whitespace-pre-wrap break-words",
              !expanded && "line-clamp-2",
            )}
          >
            {value}
          </div>
          <button
            type="button"
            onClick={() => setExpanded((current) => !current)}
            className="w-fit text-[11px] text-muted-foreground hover:text-foreground hover:underline"
          >
            {expanded ? "Show less" : `Show full (${value.length.toLocaleString()} chars)`}
          </button>
        </div>
      );
    }
    return <span className="whitespace-pre-wrap break-words text-foreground">{value}</span>;
  }

  if (Predicate.isNumber(value) || Predicate.isBoolean(value) || value === null) {
    return <span className="font-mono text-foreground">{String(value)}</span>;
  }

  return (
    <pre className="max-h-40 overflow-auto rounded bg-muted/40 p-2 font-mono text-[11px] leading-relaxed whitespace-pre-wrap break-words text-foreground/90">
      {Option.getOrElse(encodePrettyJson(value), () => "")}
    </pre>
  );
}
