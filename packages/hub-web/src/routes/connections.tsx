import * as Credential from "@agx-hub/domain/Credential";
import * as Resource from "@agx-hub/domain/Resource";
import type * as Team from "@agx-hub/domain/Team";
import { useQuery } from "@tanstack/react-query";
import { createFileRoute, Link, useRouter } from "@tanstack/react-router";
import * as Match from "effect/Match";
import * as Schema from "effect/Schema";
import { ArrowUpRight, Pencil, Plus, Trash2 } from "lucide-react";
import { useMemo } from "react";
import * as Api from "#/api/Api.ts";
import * as Credentials from "#/api/Credentials.ts";
import { runtime } from "#/api/runtime.ts";
import { useManages } from "#/components/config.tsx";
import { ConfirmDialog } from "#/components/confirm.tsx";
import { StatusBadge } from "#/components/connection-state.tsx";
import { ErrorAlert, LoadAlert } from "#/components/errors.tsx";
import { InfoTip } from "#/components/info-tip.tsx";
import { SignInButton, SignInStatus, useSignIn } from "#/components/oauth-connect.tsx";
import { SignInTarget } from "#/api/SignIns.ts";
import { ServerConnectionsCard } from "#/components/server-connect.tsx";
import { isPersonalGit, SharedCredentialForm } from "#/components/shared-credential-form.tsx";
import { formatDate, Loading, PageHeader, pageTitle } from "#/components/page.tsx";
import { RouteDialog, useSearchDialogs } from "#/components/route-dialog.tsx";
import { Badge } from "#/components/ui/badge.tsx";
import { Button, buttonVariants } from "#/components/ui/button.tsx";
import { Card, CardContent, CardHeader, CardTitle } from "#/components/ui/card.tsx";
import { DialogBody, DialogHeader, DialogTitle } from "#/components/ui/dialog.tsx";
import { cn } from "cn";

const CredentialsDialogs = Schema.Struct({
  /** The new shared credential dialog is open. */
  new: Schema.optional(Schema.Literal("credential")),
  /** The edit dialog of this shared credential is open. */
  edit: Schema.optional(Schema.String),
  /** The delete confirmation of this shared credential is open. */
  delete: Schema.optional(Schema.String),
});

const CredentialsSearch = Schema.Struct({
  /** A server to connect, from the link `hub_get_context` gives harnesses. */
  connect: Schema.optional(Schema.String),
  /** Which of your connections to it, from the same link; `default` when absent. */
  connection: Schema.optional(Schema.String),
  ...CredentialsDialogs.fields,
});

export const Route = createFileRoute("/connections")({
  head: () => ({ meta: [{ title: pageTitle("Connections") }] }),
  validateSearch: Schema.toStandardSchemaV1(CredentialsSearch),
  component: CredentialsPage,
});

function CredentialsPage() {
  const search = Route.useSearch();
  const dialogs = useSearchDialogs(CredentialsDialogs);
  const manages = useManages();
  const connections = useQuery(Api.connections);
  const credentials = useQuery(Api.credentials);
  const open = dialogs.open;
  const close = dialogs.close;

  /** The dialog the URL asks for: a new shared credential, editing one, or entering a secret for one server. */
  const shown = useMemo(
    () =>
      search.new === "credential"
        ? ({ kind: "new" } as const)
        : search.edit === undefined
          ? undefined
          : ({ kind: "edit", credentialId: search.edit } as const),
    [search.new, search.edit],
  );
  // Connections show under their servers; personal Git credentials beside the shared ones.
  const shared = (credentials.data ?? []).filter(
    (credential) => Credential.isShared(credential.owner) || isPersonalGit(credential),
  );
  const changeable = (credential: Credential.Credential) => manages || isPersonalGit(credential);

  return (
    <>
      <PageHeader
        title="Connections"
        description="Your sign-ins to MCP servers, your Git credentials, and the shared credentials of your organization. Secrets are encrypted and never shown again."
      />
      <div className="grid grid-cols-[minmax(0,1fr)] gap-6">
        <Connections
          connections={connections}
          highlight={search.connect}
          connection={
            search.connection !== undefined && Resource.isConnectionName(search.connection)
              ? search.connection
              : undefined
          }
        />
        <SharedCredentials
          credentials={credentials}
          shared={shared}
          manages={manages}
          onNew={() => open({ new: "credential" })}
          onEdit={(credentialId) => open({ edit: credentialId })}
          onDelete={(credentialId) => open({ delete: credentialId })}
        />
      </div>
      <RouteDialog value={shown} onClose={close} className="sm:max-w-xl">
        {(value) =>
          Match.value(value).pipe(
            Match.discriminatorsExhaustive("kind")({
              new: () => <SharedCredentialForm credential={undefined} personal onSaved={close} />,
              edit: ({ credentialId }) => (
                <EditSharedCredential credentialId={credentialId} credentials={credentials} onSaved={close} />
              ),
            }),
          )
        }
      </RouteDialog>
      <ConfirmDialog
        value={shared.find((credential) => credential.id === search.delete && changeable(credential))}
        onClose={close}
        title={(credential) => `Delete ${credential.name}?`}
        description={(credential) =>
          isPersonalGit(credential)
            ? "Your skill sources that fetch with it fail their next check until they get another credential."
            : "MCP servers that use it stop working until they get another credential."
        }
        confirmLabel="Delete credential"
        pendingLabel="Deleting…"
        errorTitle={(credential) => `Could not delete ${credential.name}`}
        onConfirm={(credential) => runtime.runPromise(Credentials.remove(credential.id))}
        invalidates={[Api.keys.credentials, Api.keys.connections]}
      />
    </>
  );
}

/** The edit dialog of one shared credential, once the credentials are known. */
function EditSharedCredential({
  credentialId,
  credentials,
  onSaved,
}: {
  readonly credentialId: string;
  readonly credentials: ReturnType<typeof useQuery<ReadonlyArray<Credential.Credential>>>;
  readonly onSaved: () => void;
}) {
  const credential = credentials.data?.find(
    (candidate) => candidate.id === credentialId && (Credential.isShared(candidate.owner) || isPersonalGit(candidate)),
  );
  if (credential === undefined) {
    return (
      <>
        <DialogHeader>
          <DialogTitle>Edit credential</DialogTitle>
        </DialogHeader>
        <DialogBody>
          {credentials.isPending ? (
            <Loading />
          ) : credentials.isError ? (
            <LoadAlert query={credentials} what="the credentials" />
          ) : (
            <ErrorAlert
              error={new Credential.CredentialNotFound({ credentialId })}
              title="Could not open the credential"
            />
          )}
        </DialogBody>
      </>
    );
  }
  return <SharedCredentialForm credential={credential} onSaved={onSaved} />;
}

const kindLabel: Readonly<Record<Credential.CredentialKind, string>> = {
  none: "none",
  bearer: "token",
  headers: "headers",
  oauth: "OAuth",
};

function Connections({
  connections,
  highlight,
  connection,
}: {
  readonly connections: ReturnType<typeof useQuery<ReadonlyArray<Credential.ServerConnections>>>;
  readonly highlight: string | undefined;
  readonly connection: Resource.ConnectionName | undefined;
}) {
  const resources = useQuery(Api.resources);
  const router = useRouter();
  // An unfinished server is connected in its own steps.
  const drafts = new Set((resources.data ?? []).filter((resource) => resource.draft).map((resource) => resource.id));
  const shown = (connections.data ?? []).filter((connection) => !drafts.has(connection.resourceId));
  return (
    <section aria-labelledby="your-sign-ins" className="grid gap-3">
      <div className="flex items-center gap-1.5">
        <h2 id="your-sign-ins" className="text-sm font-medium text-muted-foreground">
          Your sign-ins
        </h2>
        <InfoTip label="About your sign-ins">
          MCP servers you may connect your own accounts to, each sign-in a named connection (default first; add one per
          extra account). Until you connect, agx hub uses a shared credential or none, if the server allows it.
        </InfoTip>
      </div>
      <LoadAlert query={connections} what="your connections" />
      {connections.isPending ? <Loading /> : null}
      {connections.isSuccess && shown.length === 0 ? (
        <p className="text-sm text-muted-foreground">
          No MCP server takes a personal sign-in yet. Add one on MCP servers, and connect it here or as you add it.
        </p>
      ) : null}
      {shown.map((server) => (
        <ServerConnectionsCard
          key={server.resourceId}
          resourceId={server.resourceId}
          highlighted={server.resourceId === highlight}
          connection={server.resourceId === highlight ? connection : undefined}
          returnTo={router.buildLocation({ to: "/connections", search: { connect: server.resourceId } }).href}
          actions={
            <Link
              to="/servers/$resourceId"
              params={{ resourceId: server.resourceId }}
              search={{}}
              aria-label={`Open ${server.name}`}
              title="Open the server"
              className={cn(buttonVariants({ size: "icon-sm", variant: "ghost" }))}
            >
              <ArrowUpRight />
            </Link>
          }
        />
      ))}
    </section>
  );
}

function ownerLabel(owner: Credential.Owner, teams: ReadonlyArray<Team.Team>): string {
  return Credential.Owner.match(owner, {
    User: () => "You",
    Org: () => "Organization",
    Team: ({ teamId }) => `Team ${teams.find((team) => team.id === teamId)?.name ?? teamId}`,
  });
}

function SharedCredentials({
  credentials,
  shared,
  manages,
  onNew,
  onEdit,
  onDelete,
}: {
  readonly credentials: ReturnType<typeof useQuery<ReadonlyArray<Credential.Credential>>>;
  readonly shared: ReadonlyArray<Credential.Credential>;
  readonly manages: boolean;
  readonly onNew: () => void;
  readonly onEdit: (credentialId: string) => void;
  readonly onDelete: (credentialId: string) => void;
}) {
  const teams = useQuery(Api.teams);
  return (
    <Card className="py-0">
      <CardHeader className="flex flex-col gap-3 py-3.5 sm:flex-row sm:items-center sm:justify-between sm:gap-4">
        <CardTitle className="flex items-center gap-1.5">
          <span>Credentials</span>
          <InfoTip label="About credentials">
            Service accounts of the organization or a team, which an MCP server or skill source uses when it says so (a
            team&apos;s only works for its members), and your own Git tokens, which only your skill sources fetch with.
          </InfoTip>
        </CardTitle>
        <Button size="sm" onClick={onNew}>
          <Plus />
          New credential
        </Button>
      </CardHeader>
      <CardContent className="divide-y px-0">
        <LoadAlert query={credentials} what="the credentials" className="mx-4 mb-4 w-auto" />
        {credentials.isPending ? <Loading /> : null}
        {credentials.isSuccess && shared.length === 0 ? (
          <p className="px-4 pt-2 pb-5 text-sm text-muted-foreground">
            No credentials yet.
            {manages
              ? " Create one for a service account the organization or a team uses, or a Git token of your own."
              : " Create a Git token of your own to import skills from a private repository."}
          </p>
        ) : null}
        {shared.map((credential) => (
          <SharedRow
            key={credential.id}
            credential={credential}
            owner={ownerLabel(credential.owner, teams.data ?? [])}
            manages={manages || isPersonalGit(credential)}
            onEdit={() => onEdit(credential.id)}
            onDelete={() => onDelete(credential.id)}
          />
        ))}
      </CardContent>
    </Card>
  );
}

function SharedRow({
  credential,
  owner,
  manages,
  onEdit,
  onDelete,
}: {
  readonly credential: Credential.Credential;
  readonly owner: string;
  readonly manages: boolean;
  readonly onEdit: () => void;
  readonly onDelete: () => void;
}) {
  const signIn = useSignIn();
  const startSignIn = () =>
    signIn.start({
      target: SignInTarget.Credential({ credentialId: credential.id }),
      redirect: credential.oauth?.settings.redirect ?? "hub",
      authorize: () => runtime.runPromise(Credentials.authorize(credential.id)),
    });
  const oauth = credential.oauth;
  const details = [
    credential.id,
    ...credential.headerNames,
    ...(oauth === null ? [] : [oauth.serverUrl]),
    ...(oauth?.expiresAt === null || oauth?.expiresAt === undefined ? [] : [`expires ${formatDate(oauth.expiresAt)}`]),
  ];
  return (
    <div className="grid gap-2 px-4 py-3">
      <div className="flex flex-wrap items-center gap-4">
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-2">
            <span className="min-w-0 truncate font-medium">{credential.name}</span>
            <Badge variant="secondary">{kindLabel[credential.kind]}</Badge>
            <Badge variant="outline">{owner}</Badge>
            {oauth === null ? null : <StatusBadge status={oauth.connected ? "connected" : "not_connected"} />}
          </div>
          <div className="font-mono text-xs break-all text-muted-foreground">{details.join(" · ")}</div>
          {oauth?.lastError === null || oauth?.lastError === undefined ? null : (
            <p className="text-xs text-muted-foreground">
              Last refresh failed: <span className="text-foreground">{oauth.lastError}</span>
            </p>
          )}
        </div>
        {manages ? (
          <div className="flex gap-2">
            {oauth === null ? null : (
              <SignInButton signIn={signIn} mine again={oauth.connected} onClick={startSignIn} />
            )}
            <Button size="icon" variant="ghost" aria-label={`Edit ${credential.name}`} title="Edit" onClick={onEdit}>
              <Pencil />
            </Button>
            <Button
              size="icon"
              variant="ghost"
              aria-label={`Delete ${credential.name}`}
              title="Delete"
              onClick={onDelete}
            >
              <Trash2 />
            </Button>
          </div>
        ) : null}
      </div>
      <SignInStatus signIn={signIn} />
    </div>
  );
}
