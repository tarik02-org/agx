import * as Client from "@agx-hub/domain/Client";
import * as ContextTag from "@agx-hub/domain/ContextTag";
import { useMutation, useQuery } from "@tanstack/react-query";
import type { UseQueryResult } from "@tanstack/react-query";
import { createFileRoute } from "@tanstack/react-router";
import * as Schema from "effect/Schema";
import { Bot, KeyRound, Monitor, Pencil, Plus, Trash2 } from "lucide-react";
import * as Api from "#/api/Api.ts";
import { tagGroupsHint, useContextTags } from "#/components/config.tsx";
import { ConfirmDialog } from "#/components/confirm.tsx";
import { CopyButton } from "#/components/copy-button.tsx";
import { ErrorAlert, LoadAlert } from "#/components/errors.tsx";
import { filled, formSchema, showOnField, submitHandler, useAppForm } from "#/components/form.tsx";
import { HarnessSetup } from "#/components/harness-setup.tsx";
import { EmptyState, ListSkeleton } from "#/components/list.tsx";
import { formatDate, Loading, PageHeader, pageTitle } from "#/components/page.tsx";
import { RouteDialog, useSearchDialogs } from "#/components/route-dialog.tsx";
import { Badge } from "#/components/ui/badge.tsx";
import { Button } from "#/components/ui/button.tsx";
import { Card, CardContent, CardHeader, CardTitle } from "#/components/ui/card.tsx";
import { DialogBody, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "#/components/ui/dialog.tsx";

const ClientsSearch = Schema.Struct({
  /** The new-client dialog is open. */
  new: Schema.optional(Schema.Literal("client")),
  /** The settings dialog of this client is open. */
  edit: Schema.optional(Schema.String),
  /** The delete confirmation of this client is open. */
  delete: Schema.optional(Schema.String),
  /** The new-token dialog of this client is open. */
  token: Schema.optional(Schema.String),
  /** The revoke confirmation of this API token is open. */
  revoke: Schema.optional(Schema.String),
  /** The sign-out confirmation of this OAuth grant (`<clientId> <oauthClientId>`) is open. */
  signOut: Schema.optional(Schema.String),
});

export const Route = createFileRoute("/clients")({
  head: () => ({ meta: [{ title: pageTitle("Clients") }] }),
  validateSearch: Schema.toStandardSchemaV1(ClientsSearch),
  component: Clients,
});

const toolLoadingOptions = [
  {
    value: "native",
    label: "Tools in the list",
    detail: "Every tool listed by name; the harness loads them as it likes",
  },
  {
    value: "search",
    label: "Tools via hub_search_tools",
    detail: "Only hub_search_tools and hub_call_tool listed, for harnesses that list every tool up front",
  },
];

const toolLoadingHint =
  "In the list: agx hub lists every tool of your MCP servers, and the harness may still load them on demand itself. " +
  "Via hub_search_tools: agx hub lists only hub_search_tools and hub_call_tool, which find and run them.";

const manageHint =
  "Adds tools to connect MCP servers, import and edit skills, tag and turn things on or off, as you and with your permissions; deleting asks you first.";

const isClientName = Schema.is(Client.ClientName);
const isToolLoading = Schema.is(Client.ToolLoading);

const ClientForm = formSchema(
  { name: Schema.String, tags: Schema.Array(Schema.String), toolLoading: Schema.String, manage: Schema.Boolean },
  (value) => [[["name"], isClientName(value.name.trim()), "Name it with a letter or digit, in up to 100 characters"]],
);

const serverFields = { ClientNameTaken: "name" } as const;

/** A grant's place in the `signOut` search parameter. */
const grantKey = (clientId: string, oauthClientId: string) => `${clientId} ${oauthClientId}`;

function Clients() {
  const clients = useQuery(Api.clients);
  const dialogs = useSearchDialogs(ClientsSearch);
  const search = dialogs.value;
  const close = dialogs.close;
  const openNew = () => dialogs.open({ new: "client" });
  const all = clients.data ?? [];
  const tokens = all.flatMap((client) => client.apiTokens.map((token) => ({ client, token })));
  const grants = all.flatMap((client) => client.oauthGrants.map((grant) => ({ client, grant })));

  return (
    <>
      <PageHeader
        title="Clients"
        description={
          <>
            Where you run harnesses: a laptop, a CI job, an agent host. A harness signs in for a client with MCP OAuth,
            or sends one of its API tokens as <code className="font-mono text-xs">Authorization: Bearer agxh_…</code>.
            The client decides what its sessions get: the context tags{" "}
            <code className="font-mono text-xs">client:&lt;slug&gt;</code> and its own, how they load MCP server tools,
            and whether they may manage agx hub.
          </>
        }
      >
        <Button onClick={openNew}>
          <Plus />
          New client
        </Button>
      </PageHeader>
      <LoadAlert query={clients} what="your clients" className="mb-4" />
      {clients.isPending ? <ListSkeleton /> : null}
      {clients.data?.length === 0 ? (
        <EmptyState
          icon={Monitor}
          title="No clients yet"
          description="Add one and create an API token for it, or point a harness at agx hub's MCP endpoint: its first use opens agx hub to sign in and pick or name the client."
        >
          <Button variant="outline" onClick={openNew}>
            <Plus />
            New client
          </Button>
          <div className="w-full max-w-xl text-left">
            <HarnessSetup />
          </div>
        </EmptyState>
      ) : null}
      <div className="grid gap-4">
        {all.map((client) => (
          <ClientCard
            key={client.id}
            client={client}
            onEdit={() => dialogs.open({ edit: client.id })}
            onDelete={() => dialogs.open({ delete: client.id })}
            onNewToken={() => dialogs.open({ token: client.id })}
            onRevoke={(tokenId) => dialogs.open({ revoke: tokenId })}
            onSignOut={(oauthClientId) => dialogs.open({ signOut: grantKey(client.id, oauthClientId) })}
          />
        ))}
      </div>
      <RouteDialog value={search.new} onClose={close} className="sm:max-w-md">
        {() => <ClientSettings client={null} onSaved={close} />}
      </RouteDialog>
      <RouteDialog value={search.edit} onClose={close} className="sm:max-w-md">
        {(id) => {
          const client = all.find((candidate) => candidate.id === id);
          return client === undefined ? (
            <Missing title="Edit client" query={clients} clientId={id} />
          ) : (
            <ClientSettings client={client} onSaved={close} />
          );
        }}
      </RouteDialog>
      <RouteDialog value={search.token} onClose={close} className="sm:max-w-md">
        {(id) => {
          const client = all.find((candidate) => candidate.id === id);
          return client === undefined ? (
            <Missing title="New API token" query={clients} clientId={id} />
          ) : (
            <NewToken client={client} onDone={close} />
          );
        }}
      </RouteDialog>
      <ConfirmDialog
        value={all.find((client) => client.id === search.delete)}
        onClose={close}
        title={(client) => `Delete ${client.name}?`}
        description={() =>
          "Its API tokens are revoked and its signed-in harnesses signed out; they lose access at once. Rules that named only this client go too."
        }
        confirmLabel="Delete client"
        pendingLabel="Deleting…"
        errorTitle={(client) => `Could not delete ${client.name}`}
        onConfirm={(client) => Api.run((api) => api.clients.delete({ params: { clientId: client.id } }))}
        invalidates={[Api.keys.clients, Api.keys.contextTags, Api.keys.selection, Api.keys.rules]}
      />
      <ConfirmDialog
        value={tokens.find(({ token }) => token.id === search.revoke)}
        onClose={close}
        title={({ token }) => `Revoke ${token.name}?`}
        description={({ client }) => `Harnesses using it on ${client.name} lose access at once.`}
        confirmLabel="Revoke token"
        pendingLabel="Revoking…"
        errorTitle={({ token }) => `Could not revoke ${token.name}`}
        onConfirm={({ client, token }) =>
          Api.run((api) => api.clients.revokeApiToken({ params: { clientId: client.id, tokenId: token.id } }))
        }
        invalidates={[Api.keys.clients]}
      />
      <ConfirmDialog
        value={grants.find(({ client, grant }) => grantKey(client.id, grant.oauthClientId) === search.signOut)}
        onClose={close}
        title={({ grant }) => `Sign ${grant.oauthClientName} out?`}
        description={({ client }) => `It loses access through ${client.name} at once, until it signs in again.`}
        confirmLabel="Sign out"
        pendingLabel="Signing out…"
        errorTitle={({ grant }) => `Could not sign ${grant.oauthClientName} out`}
        onConfirm={({ client, grant }) =>
          Api.run((api) =>
            api.clients.revokeOAuthGrant({ params: { clientId: client.id, oauthClientId: grant.oauthClientId } }),
          )
        }
        invalidates={[Api.keys.clients]}
      />
    </>
  );
}

/** A dialog for a client the list no longer (or not yet) holds. */
function Missing({
  title,
  query,
  clientId,
}: {
  readonly title: string;
  readonly query: UseQueryResult<ReadonlyArray<Client.Client>>;
  readonly clientId: string;
}) {
  return (
    <>
      <DialogHeader>
        <DialogTitle>{title}</DialogTitle>
      </DialogHeader>
      <DialogBody>
        {query.isPending ? (
          <Loading />
        ) : query.isError ? (
          <LoadAlert query={query} what="your clients" />
        ) : (
          <ErrorAlert error={new Client.ClientNotFound({ clientId })} title="Could not open the client" />
        )}
      </DialogBody>
    </>
  );
}

function ClientCard({
  client,
  onEdit,
  onDelete,
  onNewToken,
  onRevoke,
  onSignOut,
}: {
  readonly client: Client.Client;
  readonly onEdit: () => void;
  readonly onDelete: () => void;
  readonly onNewToken: () => void;
  readonly onRevoke: (tokenId: string) => void;
  readonly onSignOut: (oauthClientId: string) => void;
}) {
  const loading = toolLoadingOptions.find((option) => option.value === client.toolLoading)?.label;
  return (
    <Card className="gap-0 py-0">
      <CardHeader className="flex flex-wrap items-start gap-3 border-b px-4 py-3">
        <div className="min-w-0 flex-1">
          <CardTitle className="flex min-w-0 flex-wrap items-center gap-2">
            <span className="truncate">{client.name}</span>
            {client.manage ? <Badge variant="outline">manages agx hub</Badge> : null}
          </CardTitle>
          <div className="mt-1.5 flex flex-wrap items-center gap-1.5">
            {ContextTag.ofClient(client).map((tag) => (
              <Badge key={tag} variant="secondary" className="font-mono">
                {tag}
              </Badge>
            ))}
            <span className="text-xs text-muted-foreground">
              {loading} · added {formatDate(client.createdAt)}
            </span>
          </div>
        </div>
        <Button size="sm" variant="outline" onClick={onNewToken}>
          <Plus />
          API token
        </Button>
        <Button size="icon" variant="ghost" aria-label={`Edit ${client.name}`} title="Edit" onClick={onEdit}>
          <Pencil />
        </Button>
        <Button size="icon" variant="ghost" aria-label={`Delete ${client.name}`} title="Delete" onClick={onDelete}>
          <Trash2 />
        </Button>
      </CardHeader>
      <CardContent className="divide-y px-0">
        {client.apiTokens.length === 0 && client.oauthGrants.length === 0 ? (
          <div className="px-4 py-3 text-sm text-muted-foreground">
            No credentials yet: create an API token, or sign a harness in and pick this client.
          </div>
        ) : null}
        {client.apiTokens.map((token) => (
          <div key={token.id} className="flex items-center gap-3 px-4 py-2.5">
            <KeyRound className="size-4 shrink-0 text-muted-foreground" />
            <div className="min-w-0 flex-1">
              <div className="truncate text-sm font-medium">{token.name}</div>
              <div className="text-xs text-muted-foreground">
                API token <span className="font-mono">{token.prefix}…</span> · created {formatDate(token.createdAt)} ·{" "}
                {token.lastUsedAt === null ? "never used" : `last used ${formatDate(token.lastUsedAt)}`}
              </div>
            </div>
            <Button
              size="icon"
              variant="ghost"
              aria-label={`Revoke ${token.name}`}
              title="Revoke"
              onClick={() => onRevoke(token.id)}
            >
              <Trash2 />
            </Button>
          </div>
        ))}
        {client.oauthGrants.map((grant) => (
          <div key={grant.oauthClientId} className="flex items-center gap-3 px-4 py-2.5">
            <Bot className="size-4 shrink-0 text-muted-foreground" />
            <div className="min-w-0 flex-1">
              <div className="truncate text-sm font-medium">{grant.oauthClientName}</div>
              <div className="truncate text-xs text-muted-foreground">
                Signed in with OAuth · <span className="font-mono">{grant.oauthClientId}</span>
              </div>
            </div>
            <Button
              size="icon"
              variant="ghost"
              aria-label={`Sign ${grant.oauthClientName} out`}
              title="Sign out"
              onClick={() => onSignOut(grant.oauthClientId)}
            >
              <Trash2 />
            </Button>
          </div>
        ))}
      </CardContent>
    </Card>
  );
}

/** A new client (`client` null), or an existing one's settings. */
function ClientSettings({ client, onSaved }: { readonly client: Client.Client | null; readonly onSaved: () => void }) {
  const suggestions = useContextTags();
  const save = useMutation({
    meta: {
      error: {
        title: client === null ? "Could not add the client" : "Could not save the client",
        fields: serverFields,
      },
      invalidates: [Api.keys.clients, Api.keys.contextTags, Api.keys.selection],
    },
    mutationFn: (payload: Client.CreateClient) =>
      client === null
        ? Api.run((api) => api.clients.create({ payload }))
        : Api.run((api) => api.clients.update({ params: { clientId: client.id }, payload })),
  });
  const defaults: typeof ClientForm.Type = {
    name: client?.name ?? "",
    tags: client?.tags ?? [],
    toolLoading: client?.toolLoading ?? "native",
    manage: client?.manage ?? false,
  };
  const form = useAppForm({
    defaultValues: defaults,
    validators: { onChange: ClientForm },
    onSubmit: ({ value, formApi }) =>
      save
        .mutateAsync({
          name: value.name.trim(),
          tags: value.tags,
          toolLoading: isToolLoading(value.toolLoading) ? value.toolLoading : "native",
          manage: value.manage,
        })
        .then(onSaved, showOnField(formApi, serverFields)),
  });
  return (
    <form className="contents" noValidate onSubmit={submitHandler(form)}>
      <DialogHeader>
        <DialogTitle>{client === null ? "New client" : `Edit ${client.name}`}</DialogTitle>
        <DialogDescription>
          {client === null
            ? "Where you run harnesses; add API tokens to it, or pick it when a harness signs in."
            : `Its slug stays client:${client.slug}, so rules naming it keep matching when you rename it.`}
        </DialogDescription>
      </DialogHeader>
      <DialogBody>
        <form.AppField name="name">
          {(field) => <field.TextField label="Name" placeholder="e.g. Work laptop" maxLength={100} autoFocus />}
        </form.AppField>
        <form.AppField name="tags">
          {(field) => (
            <field.TagsField
              label="Context tags"
              suggestions={suggestions}
              fixed={client === null ? [] : [ContextTag.client(client.slug)]}
              description={`Every session through it carries them, besides client:<slug>; rules match them. agx hub sets harness: and client: tags itself and ignores them here. ${tagGroupsHint}`}
            />
          )}
        </form.AppField>
        <form.AppField name="toolLoading">
          {(field) => (
            <field.SelectField label="MCP server tools" options={toolLoadingOptions} description={toolLoadingHint} />
          )}
        </form.AppField>
        <form.AppField name="manage">
          {(field) => <field.SwitchField label="Let its harnesses manage agx hub" description={manageHint} />}
        </form.AppField>
      </DialogBody>
      <DialogFooter>
        <form.AppForm>
          <form.SubmitButton pendingLabel={client === null ? "Adding…" : "Saving…"}>
            {client === null ? "Add client" : "Save"}
          </form.SubmitButton>
        </form.AppForm>
      </DialogFooter>
    </form>
  );
}

const TokenForm = formSchema({ name: Schema.String }, (value) => [[["name"], filled(value.name), "Name the token"]]);

/** Create an API token of a client, then show its secret once. */
function NewToken({ client, onDone }: { readonly client: Client.Client; readonly onDone: () => void }) {
  const create = useMutation({
    mutationFn: (payload: Client.CreateApiToken) =>
      Api.run((api) => api.clients.createApiToken({ params: { clientId: client.id }, payload })),
    meta: { error: { title: "Could not create the token" }, invalidates: [Api.keys.clients] },
  });
  const form = useAppForm({
    defaultValues: { name: "" },
    validators: { onChange: TokenForm },
    onSubmit: ({ value }) =>
      create.mutateAsync({ name: value.name.trim() }).then(
        () => undefined,
        () => undefined,
      ),
  });

  if (create.data !== undefined) {
    return (
      <>
        <DialogHeader>
          <DialogTitle>{create.data.token.name}</DialogTitle>
          <DialogDescription>
            Copy the token now: it is shown only once. It acts as you, through {client.name}.
          </DialogDescription>
        </DialogHeader>
        <DialogBody>
          <code className="rounded-lg bg-muted p-3 font-mono text-xs break-all select-all">{create.data.secret}</code>
          <CopyButton text={create.data.secret} />
        </DialogBody>
        <DialogFooter>
          <Button onClick={onDone}>Done</Button>
        </DialogFooter>
      </>
    );
  }
  return (
    <form className="contents" noValidate onSubmit={submitHandler(form)}>
      <DialogHeader>
        <DialogTitle>New API token</DialogTitle>
        <DialogDescription>
          For a harness on {client.name} that cannot sign in with OAuth; it gets what {client.name} is set up for.
        </DialogDescription>
      </DialogHeader>
      <DialogBody>
        <form.AppField name="name">
          {(field) => <field.TextField label="Name" placeholder="e.g. codex" maxLength={100} autoFocus />}
        </form.AppField>
      </DialogBody>
      <DialogFooter>
        <form.AppForm>
          <form.SubmitButton pendingLabel="Creating…">Create token</form.SubmitButton>
        </form.AppForm>
      </DialogFooter>
    </form>
  );
}
