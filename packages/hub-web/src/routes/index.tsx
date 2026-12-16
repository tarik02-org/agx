import * as Resource from "@agx-hub/domain/Resource";
import { useQuery } from "@tanstack/react-query";
import { createFileRoute, Link } from "@tanstack/react-router";
import * as Option from "effect/Option";
import { ArrowRight, Check, Circle, KeyRound, Monitor, Plug, ShieldCheck } from "lucide-react";
import type { LucideIcon } from "lucide-react";
import type { ReactNode } from "react";
import * as Api from "#/api/Api.ts";
import { requestOf } from "#/components/context-picker.tsx";
import { ErrorAlert } from "#/components/errors.tsx";
import { HarnessSetup } from "#/components/harness-setup.tsx";
import { InfoTip } from "#/components/info-tip.tsx";
import { Loading, PageHeader, pageTitle } from "#/components/page.tsx";
import { buttonVariants } from "#/components/ui/button.tsx";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "#/components/ui/card.tsx";
import { Progress } from "#/components/ui/progress.tsx";
import { readStored, seenSetup } from "#/lib/local-storage.ts";
import { cn } from "cn";

export const Route = createFileRoute("/")({
  head: () => ({ meta: [{ title: pageTitle("Home") }] }),
  component: Home,
});

type StatPath = "/clients" | "/servers" | "/approvals" | "/connections";

function Stat({
  to,
  icon: Icon,
  label,
  value,
  detail,
}: {
  readonly to: StatPath;
  readonly icon: LucideIcon;
  readonly label: string;
  readonly value: number | string | undefined;
  readonly detail: string;
}) {
  return (
    <Link to={to} search={{}} className="group">
      <Card className="h-full gap-2 transition-colors group-hover:bg-accent/50">
        <CardHeader className="flex flex-row items-center justify-between">
          <CardDescription>{label}</CardDescription>
          <Icon className="size-4 text-muted-foreground" />
        </CardHeader>
        <CardContent>
          <div className="text-2xl font-semibold tabular-nums">{value ?? "–"}</div>
          <p className="text-xs text-muted-foreground">{detail}</p>
        </CardContent>
      </Card>
    </Link>
  );
}

function ChecklistItem({
  done,
  title,
  description,
  action,
}: {
  readonly done: boolean;
  readonly title: string;
  readonly description: ReactNode;
  readonly action: ReactNode;
}) {
  return (
    <li className="flex flex-wrap items-start gap-3 py-3 first:pt-0 last:pb-0">
      <span
        className={cn(
          "mt-0.5 flex size-5 shrink-0 items-center justify-center rounded-full border",
          done ? "border-primary bg-primary text-primary-foreground" : "text-muted-foreground",
        )}
      >
        {done ? <Check className="size-3.5" /> : <Circle className="size-2 fill-current" />}
      </span>
      <div className="min-w-0 flex-1 basis-48">
        <div className={cn("text-sm font-medium", done && "text-muted-foreground line-through")}>{title}</div>
        <div className="text-sm text-muted-foreground">{description}</div>
      </div>
      {done ? null : <div className="shrink-0">{action}</div>}
    </li>
  );
}

function Attention({
  to,
  children,
}: {
  readonly to: "/approvals" | "/connections" | "/skills";
  readonly children: ReactNode;
}) {
  return (
    <li>
      <Link
        to={to}
        search={{}}
        className="flex items-center justify-between gap-3 rounded-md px-2 py-2 text-sm hover:bg-accent"
      >
        <span className="min-w-0">{children}</span>
        <ArrowRight className="size-4 shrink-0 text-muted-foreground" />
      </Link>
    </li>
  );
}

function Home() {
  const me = useQuery(Api.me);
  const inOrganization = me.data?.organization !== null && me.data?.organization !== undefined;
  const resources = useQuery({ ...Api.resources, enabled: inOrganization });
  const clients = useQuery(Api.clients);
  const approvals = useQuery({ ...Api.approvals, enabled: inOrganization });
  const connections = useQuery({ ...Api.connections, enabled: inOrganization });
  const sources = useQuery({ ...Api.skillSources, enabled: inOrganization });
  const selection = useQuery({ ...Api.selection(requestOf({}, [])), enabled: inOrganization });

  const pending = approvals.data?.filter((approval) => approval.status === "pending") ?? [];
  // An unfinished server is waiting in its own steps, not for a sign-in here.
  const drafts = new Set((resources.data ?? []).filter((resource) => resource.draft).map((resource) => resource.id));
  const unconnected =
    connections.data?.filter(
      (connection) =>
        !connection.connections.some((own) => own.name === Resource.defaultConnection && own.status === "connected") &&
        connection.shared === null &&
        !connection.anonymous &&
        !drafts.has(connection.resourceId),
    ) ?? [];
  const failing = sources.data?.filter((source) => source.lastCheckError !== null) ?? [];
  const failed = [resources, clients, approvals, connections, sources, selection].filter((query) => query.isError);
  // "All clear" and the checklist only once what they are worked out from has loaded.
  const attentionLoaded = approvals.isSuccess && connections.isSuccess && sources.isSuccess && resources.isSuccess;
  const stepsLoaded = clients.isSuccess && resources.isSuccess && connections.isSuccess && selection.isSuccess;
  const servers = (resources.data ?? []).filter(
    (resource) => Resource.ResourceSpec.guards.McpServer(resource.spec) && !resource.draft,
  );
  const selected = selection.data?.selected ?? [];
  const steps = [
    (clients.data?.length ?? 0) > 0,
    servers.length > 0,
    servers.length > 0 && unconnected.length === 0,
    selected.some((entry) => Resource.ResourceSpec.guards.Skill(entry.resource.spec)),
    Option.isSome(readStored(seenSetup)),
  ];
  const done = steps.filter(Boolean).length;

  return (
    <>
      <PageHeader
        title={me.data === undefined ? "Home" : `Hi, ${me.data.user.name.split(" ")[0] ?? me.data.user.name}`}
        description="agx hub gives every coding agent you use one MCP endpoint, with your MCP servers, skills, instructions and prompts, and keeps your sign-ins in one place."
      />
      <ErrorAlert
        error={failed[0]?.error}
        title="Some of this page could not be loaded"
        onRetry={() => {
          for (const query of failed) {
            void query.refetch();
          }
        }}
        className="mb-6"
      />
      {inOrganization && stepsLoaded && done < steps.length ? (
        <Card className="mb-6">
          <CardHeader>
            <CardTitle>Get set up</CardTitle>
            <CardDescription>
              {done} of {steps.length} done. A few minutes, once; after that every harness you connect gets the same
              setup.
            </CardDescription>
            <Progress value={(done / steps.length) * 100} className="pt-2" aria-label="Setup progress" />
          </CardHeader>
          <CardContent>
            <ol className="divide-y">
              <ChecklistItem
                done={steps[0] === true}
                title="Connect your first harness"
                description="Point Claude Code, Codex or any MCP client at agx hub; it asks you to sign in once."
                action={
                  <a href="#connect" className={cn(buttonVariants({ size: "sm" }))}>
                    Show me how
                  </a>
                }
              />
              <ChecklistItem
                done={steps[1] === true}
                title="Add an MCP server"
                description="Paste a server's URL; agx hub checks it and helps you sign in."
                action={
                  <Link to="/servers/new" search={{}} className={cn(buttonVariants({ size: "sm" }))}>
                    Add a server
                  </Link>
                }
              />
              <ChecklistItem
                done={steps[2] === true}
                title="Sign in to your servers"
                description="Servers that act as you need your account once; agx hub keeps the tokens fresh."
                action={
                  <Link
                    to="/connections"
                    search={{}}
                    className={cn(buttonVariants({ size: "sm", variant: "outline" }))}
                  >
                    Sign in
                  </Link>
                }
              />
              <ChecklistItem
                done={steps[3] === true}
                title="Pick some skills"
                description="Import skills from a Git repository, or write your own."
                action={
                  <Link to="/skills" search={{}} className={cn(buttonVariants({ size: "sm", variant: "outline" }))}>
                    Browse skills
                  </Link>
                }
              />
              <ChecklistItem
                done={steps[4] === true}
                title="Check My setup"
                description="See what your harnesses get, and turn things off per client or project."
                action={
                  <Link to="/setup" search={{}} className={cn(buttonVariants({ size: "sm", variant: "outline" }))}>
                    Open My setup
                  </Link>
                }
              />
            </ol>
          </CardContent>
        </Card>
      ) : null}
      {inOrganization ? (
        <div className="mb-6 grid grid-cols-2 gap-4 lg:grid-cols-4">
          <Stat
            to="/servers"
            icon={Plug}
            label="MCP servers"
            value={resources.data === undefined ? undefined : servers.length}
            detail={`${selected.filter((entry) => Resource.ResourceSpec.guards.McpServer(entry.resource.spec)).length} on for you`}
          />
          <Stat
            to="/clients"
            icon={Monitor}
            label="Your clients"
            value={clients.data?.length}
            detail="Where your harnesses run"
          />
          <Stat
            to="/connections"
            icon={KeyRound}
            label="Sign-ins needed"
            value={connections.data === undefined ? undefined : unconnected.length}
            detail="Servers waiting for your account"
          />
          <Stat
            to="/approvals"
            icon={ShieldCheck}
            label="Pending approvals"
            value={approvals.data === undefined ? undefined : pending.length}
            detail="Tool calls waiting for you"
          />
        </div>
      ) : null}
      <div className="grid gap-6 md:grid-cols-2">
        <Card id="connect">
          <CardHeader>
            <CardTitle className="flex items-center gap-1.5">
              <span>Connect a harness</span>
              <InfoTip label="About connecting a harness">One endpoint for every agent, on every client.</InfoTip>
            </CardTitle>
          </CardHeader>
          <CardContent>
            <HarnessSetup />
          </CardContent>
        </Card>
        {inOrganization ? (
          <Card>
            <CardHeader>
              <CardTitle className="flex items-center gap-1.5">
                <span>Needs attention</span>
                <InfoTip label="About needs attention">
                  What keeps your harnesses from getting everything you set up.
                </InfoTip>
              </CardTitle>
            </CardHeader>
            <CardContent>
              {!attentionLoaded ? (
                failed.length > 0 ? (
                  <p className="py-2 text-sm text-muted-foreground">Could not check; see the alert above.</p>
                ) : (
                  <Loading label="Checking…" />
                )
              ) : pending.length + unconnected.length + failing.length === 0 ? (
                <p className="flex items-center gap-2 py-2 text-sm text-muted-foreground">
                  <Check className="size-4" /> All clear.
                </p>
              ) : (
                <ul className="-mx-2 grid">
                  {pending.map((approval) => (
                    <Attention key={approval.id} to="/approvals">
                      Approve or deny <span className="font-mono text-xs">{approval.tool}</span> on{" "}
                      {approval.serverName}
                    </Attention>
                  ))}
                  {unconnected.map((connection) => (
                    <Attention key={connection.resourceId} to="/connections">
                      Sign in to {connection.name}
                    </Attention>
                  ))}
                  {failing.map((source) => (
                    <Attention key={source.id} to="/skills">
                      Skill source {source.name} failed its last check
                    </Attention>
                  ))}
                </ul>
              )}
            </CardContent>
          </Card>
        ) : me.isSuccess ? (
          <Card>
            <CardHeader>
              <CardTitle>No organization</CardTitle>
              <CardDescription>Open the invitation link you were sent to get started.</CardDescription>
            </CardHeader>
          </Card>
        ) : null}
      </div>
    </>
  );
}
