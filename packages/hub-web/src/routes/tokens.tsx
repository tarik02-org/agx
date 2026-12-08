import { ApiToken } from "@agx-hub/domain";
import { useMutation, useQuery } from "@tanstack/react-query";
import { createFileRoute } from "@tanstack/react-router";
import * as Schema from "effect/Schema";
import { KeyRound, Plus, Trash2 } from "lucide-react";
import * as Api from "#/api/Api.ts";
import { tagGroupsHint, useContextTags } from "#/components/config.tsx";
import {
  CredentialTags,
  ToolLoadingSelect,
  toolLoadingHint,
  toolLoadingOptions,
} from "#/components/credential-settings.tsx";
import { ConfirmDialog } from "#/components/confirm.tsx";
import { CopyButton } from "#/components/copy-button.tsx";
import { LoadAlert } from "#/components/errors.tsx";
import { filled, formSchema, useAppForm, submitHandler } from "#/components/form.tsx";
import {
  emptySelection,
  MachineField,
  machineMessage,
  MachineSelection,
  namesMachine,
  toChoice,
} from "#/components/machine-picker.tsx";
import { EmptyState, ListSkeleton } from "#/components/list.tsx";
import { formatDate, PageHeader, pageTitle } from "#/components/page.tsx";
import { RouteDialog, useSearchDialogs } from "#/components/route-dialog.tsx";
import { Badge } from "#/components/ui/badge.tsx";
import { Button } from "#/components/ui/button.tsx";
import { Card, CardContent } from "#/components/ui/card.tsx";
import { DialogBody, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "#/components/ui/dialog.tsx";

const TokensSearch = Schema.Struct({
  /** The new-token dialog is open. */
  new: Schema.optional(Schema.Literal("token")),
  /** The revoke confirmation of this token is open. */
  revoke: Schema.optional(Schema.String),
});

export const Route = createFileRoute("/tokens")({
  head: () => ({ meta: [{ title: pageTitle("API tokens") }] }),
  validateSearch: Schema.toStandardSchemaV1(TokensSearch),
  component: Tokens,
});

function Tokens() {
  const tokens = useQuery(Api.tokens);
  const dialogs = useSearchDialogs(TokensSearch);
  const search = dialogs.value;
  const close = dialogs.close;
  const openNew = () => dialogs.open({ new: "token" });

  return (
    <>
      <PageHeader
        title="API tokens"
        description={
          <>
            Long-lived credentials for harnesses that cannot sign in with OAuth (those that can are under Signed-in
            harnesses). Send a token as <code className="font-mono text-xs">Authorization: Bearer &lt;token&gt;</code>{" "}
            to <code className="font-mono text-xs">/mcp</code>. Each one chooses how its harness gets MCP server tools,
            and the context tags its connections carry for rules to match (ci, env:work).
          </>
        }
      >
        <Button onClick={openNew}>
          <Plus />
          New token
        </Button>
      </PageHeader>
      <LoadAlert query={tokens} what="your tokens" className="mb-4" />
      {tokens.isPending ? <ListSkeleton /> : null}
      {tokens.data?.length === 0 ? (
        <EmptyState
          icon={KeyRound}
          title="No API tokens"
          description="Create one for a harness that cannot sign in with OAuth; it is bound to a machine and shown once."
        >
          <Button variant="outline" onClick={openNew}>
            <Plus />
            New token
          </Button>
        </EmptyState>
      ) : null}
      {tokens.data === undefined || tokens.data.length === 0 ? null : (
        <Card className="py-0">
          <CardContent className="divide-y px-0">
            {tokens.data.map((token) => (
              <TokenRow key={token.id} token={token} onRevoke={() => dialogs.open({ revoke: token.id })} />
            ))}
          </CardContent>
        </Card>
      )}
      <RouteDialog value={search.new} onClose={close} className="sm:max-w-md">
        {() => <NewToken onDone={close} />}
      </RouteDialog>
      <ConfirmDialog
        value={tokens.data?.find((token) => token.id === search.revoke)}
        onClose={close}
        title={(token) => `Revoke ${token.name}?`}
        description={() => "Harnesses using it lose access at once. This cannot be undone."}
        confirmLabel="Revoke token"
        pendingLabel="Revoking…"
        errorTitle={(token) => `Could not revoke ${token.name}`}
        onConfirm={(token) => Api.run((api) => api.tokens.revoke({ params: { tokenId: token.id } }))}
        invalidates={[Api.keys.tokens, Api.keys.contextTags]}
      />
    </>
  );
}

const TokenForm = formSchema(
  {
    name: Schema.String,
    machine: MachineSelection,
    access: ApiToken.Access,
    toolLoading: ApiToken.ToolLoading,
    tags: Schema.Array(Schema.String),
  },
  (value) => [
    [["name"], filled(value.name), "Name the token"],
    [["machine"], namesMachine(value.machine), machineMessage],
  ],
);

const tokenDefaults: typeof TokenForm.Type = {
  name: "",
  machine: emptySelection,
  access: "read",
  toolLoading: "native",
  tags: [],
};

const accessOptions = [
  { value: "read", label: "Use agx hub" },
  { value: "manage", label: "Use and manage agx hub" },
];

/** Create a token, then show its secret once. */
function NewToken({ onDone }: { readonly onDone: () => void }) {
  const suggestions = useContextTags();
  const create = useMutation({
    mutationFn: (payload: ApiToken.CreateApiToken) => Api.run((api) => api.tokens.create({ payload })),
    // It may have created its machine.
    meta: {
      error: { title: "Could not create the token" },
      invalidates: [Api.keys.tokens, Api.keys.machines, Api.keys.contextTags],
    },
  });
  const form = useAppForm({
    defaultValues: tokenDefaults,
    validators: { onChange: TokenForm },
    onSubmit: ({ value }) => {
      const machine = toChoice(value.machine);
      return machine === undefined
        ? undefined
        : create
            .mutateAsync({
              name: value.name.trim(),
              machine,
              access: value.access,
              toolLoading: value.toolLoading,
              tags: value.tags,
            })
            .then(
              () => undefined,
              () => undefined,
            );
    },
  });

  if (create.data !== undefined) {
    return <CreatedToken created={create.data} onDone={onDone} />;
  }
  return (
    <form className="contents" noValidate onSubmit={submitHandler(form)}>
      <DialogHeader>
        <DialogTitle>New token</DialogTitle>
        <DialogDescription>It acts as you, bound to one of your machines.</DialogDescription>
      </DialogHeader>
      <DialogBody>
        <form.AppField name="name">
          {(field) => <field.TextField label="Name" placeholder="e.g. codex on ci" maxLength={100} autoFocus />}
        </form.AppField>
        <form.AppField name="machine">{() => <MachineField />}</form.AppField>
        <form.AppField name="access">
          {(field) => (
            <field.SelectField
              label="Access"
              options={accessOptions}
              description="Managing adds tools to connect MCP servers, import and edit skills, tag and turn things on or off, as you and with your permissions; deleting asks you first."
            />
          )}
        </form.AppField>
        <form.AppField name="toolLoading">
          {(field) => (
            <field.SelectField label="MCP server tools" options={toolLoadingOptions} description={toolLoadingHint} />
          )}
        </form.AppField>
        <form.AppField name="tags">
          {(field) => (
            <field.TagsField
              label="Context tags"
              suggestions={suggestions}
              description={`Every connection with it carries them, besides its machine's; rules match them. agx hub sets harness: and machine: tags itself and ignores them here. ${tagGroupsHint}`}
            />
          )}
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

function CreatedToken({
  created,
  onDone,
}: {
  readonly created: ApiToken.CreatedApiToken;
  readonly onDone: () => void;
}) {
  return (
    <>
      <DialogHeader>
        <DialogTitle>{created.token.name}</DialogTitle>
        <DialogDescription>
          Copy the token now: it is shown only once. It acts as you on {created.token.machine.name}.
        </DialogDescription>
      </DialogHeader>
      <DialogBody>
        <code className="rounded-lg bg-muted p-3 font-mono text-xs break-all select-all">{created.secret}</code>
        <CopyButton text={created.secret} />
      </DialogBody>
      <DialogFooter>
        <Button onClick={onDone}>Done</Button>
      </DialogFooter>
    </>
  );
}

function TokenRow({ token, onRevoke }: { readonly token: ApiToken.ApiToken; readonly onRevoke: () => void }) {
  return (
    <div className="flex flex-wrap items-center gap-3 px-4 py-3">
      <div className="min-w-0 flex-1">
        <div className="flex min-w-0 flex-wrap items-center gap-2 font-medium">
          <span className="truncate">{token.name}</span>
          <Badge variant="secondary" className="max-w-full truncate">
            {token.machine.name}
          </Badge>
          {token.access === "manage" ? <Badge variant="outline">manages agx hub</Badge> : null}
        </div>
        <div className="text-xs text-muted-foreground">
          <span className="font-mono">{token.prefix}…</span> · created {formatDate(token.createdAt)} ·{" "}
          {token.lastUsedAt === null ? "never used" : `last used ${formatDate(token.lastUsedAt)}`}
        </div>
      </div>
      <ToolLoadingSelect
        value={token.toolLoading}
        label={token.name}
        onChange={(toolLoading) =>
          Api.run((api) => api.tokens.update({ params: { tokenId: token.id }, payload: { toolLoading } }))
        }
        invalidates={Api.keys.tokens}
      />
      <Button size="icon" variant="ghost" aria-label={`Revoke ${token.name}`} title="Revoke" onClick={onRevoke}>
        <Trash2 />
      </Button>
      <CredentialTags
        tags={token.tags}
        onChange={(tags) => Api.run((api) => api.tokens.update({ params: { tokenId: token.id }, payload: { tags } }))}
        invalidates={Api.keys.tokens}
      />
    </div>
  );
}
