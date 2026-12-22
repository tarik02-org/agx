/**
 * Connecting yourself to one MCP server, in place: your connections to it (one per account, each under a name), one
 * line each with its state and the actions of the personal methods the server allows (sign in with an OAuth
 * configuration, enter a token, or enter headers), and adding another. Used by the add-server steps, the server's page
 * and the Connections page. A user with several connections to a server puts them in their order by dragging a row
 * by its handle, or with Move up and Move down in its menu.
 */
import * as Credential from "@agx-hub/domain/Credential";
import * as Resource from "@agx-hub/domain/Resource";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import type { QueryKey } from "@tanstack/react-query";
import * as Schema from "effect/Schema";
import {
  ArrowDown,
  ArrowUp,
  Globe,
  GripVertical,
  KeyRound,
  LogIn,
  MoreHorizontal,
  Pencil,
  Plus,
  Trash2,
  UsersRound,
} from "lucide-react";
import {
  closestCenter,
  defaultDropAnimationSideEffects,
  DndContext,
  DragOverlay,
  KeyboardSensor,
  PointerSensor,
  useSensor,
  useSensors,
} from "@dnd-kit/core";
import type { DragEndEvent, DropAnimation, UniqueIdentifier } from "@dnd-kit/core";
import { restrictToParentElement, restrictToVerticalAxis } from "@dnd-kit/modifiers";
import {
  arrayMove,
  SortableContext,
  sortableKeyboardCoordinates,
  useSortable,
  verticalListSortingStrategy,
} from "@dnd-kit/sortable";
import { CSS } from "@dnd-kit/utilities";
import { useEffect, useEffectEvent, useState } from "react";
import type { ComponentProps, ReactNode } from "react";
import * as Api from "#/api/Api.ts";
import * as Connections from "#/api/Connections.ts";
import { runtime } from "#/api/runtime.ts";
import { ConfirmDialog } from "#/components/confirm.tsx";
import { StatusBadge } from "#/components/connection-state.tsx";
import { LoadAlert } from "#/components/errors.tsx";
import { InfoTip } from "#/components/info-tip.tsx";
import { filled, formSchema, submitHandler, useAppForm } from "#/components/form.tsx";
import { blankHeaders, HeaderRows, headersOf, headersProblem, HeadersField } from "#/components/headers-field.tsx";
import { connectionChanges, SignInButton, SignInStatus, useSignIn } from "#/components/oauth-connect.tsx";
import { SignInTarget } from "#/api/SignIns.ts";
import type { SignIn } from "#/components/oauth-connect.tsx";
import { Button } from "#/components/ui/button.tsx";
import { Card, CardAction, CardContent, CardDescription, CardHeader, CardTitle } from "#/components/ui/card.tsx";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "#/components/ui/dropdown-menu.tsx";
import { Skeleton } from "#/components/ui/skeleton.tsx";
import { cn } from "cn";

const { defaultConnection } = Resource;

/** The user's connection of a name to a server, if they have one. */
const connectionNamed = (
  server: Credential.ServerConnections,
  name: Resource.ConnectionName = defaultConnection,
): Credential.Connection | undefined => server.connections.find((connection) => connection.name === name);

const TokenForm = formSchema({ token: Schema.String }, (value) => [
  [["token"], filled(value.token), "Enter the token"],
]);
const HeadersForm = formSchema({ headers: HeaderRows }, (value) => {
  const problem = headersProblem(value.headers);
  return [[["headers"], problem === undefined, problem ?? ""]];
});

/**
 * Enters a token or headers for a personal connection to a server: through the Connections API, or `submit` (a
 * one-time link a harness handed out, say).
 */
export function SecretForm({
  resourceId,
  connection = defaultConnection,
  kind,
  onDone = () => undefined,
  onCancel,
  submit,
  invalidates = [],
}: {
  readonly resourceId: Resource.ResourceId;
  readonly connection?: Resource.ConnectionName;
  readonly kind: "bearer" | "headers";
  readonly onDone?: (() => void) | undefined;
  /** Shows a Cancel button beside the save. */
  readonly onCancel?: (() => void) | undefined;
  readonly submit?: ((payload: Credential.PersonalSecretInput) => Promise<Credential.ServerConnections>) | undefined;
  /** What else the save changes, beyond the connections. */
  readonly invalidates?: ReadonlyArray<QueryKey> | undefined;
}) {
  const save = useMutation({
    meta: {
      error: { title: kind === "bearer" ? "Could not save your token" : "Could not save your headers" },
      invalidates: [...connectionChanges, ...invalidates],
    },
    mutationFn: (payload: Credential.PersonalSecretInput) =>
      submit === undefined ? runtime.runPromise(Connections.connect(resourceId, connection, payload)) : submit(payload),
  });
  const tokenForm = useAppForm({
    defaultValues: { token: "" },
    validators: { onChange: TokenForm },
    onSubmit: ({ value }) =>
      save
        .mutateAsync(Credential.PersonalSecretInput.cases.Bearer.make({ token: value.token.trim() }))
        .then(onDone, () => undefined),
  });
  const headersForm = useAppForm({
    defaultValues: { headers: [...blankHeaders] },
    validators: { onChange: HeadersForm },
    onSubmit: ({ value }) =>
      save
        .mutateAsync(Credential.PersonalSecretInput.cases.Headers.make({ headers: headersOf(value.headers) }))
        .then(onDone, () => undefined),
  });
  const cancel =
    onCancel === undefined ? null : (
      <Button type="button" variant="ghost" onClick={onCancel}>
        Cancel
      </Button>
    );
  return kind === "bearer" ? (
    <form className="flex max-w-2xl flex-wrap items-start gap-2 py-1" noValidate onSubmit={submitHandler(tokenForm)}>
      <tokenForm.AppField name="token">
        {(field) => (
          <field.TextField
            aria-label="Token"
            placeholder="Paste a token"
            type="password"
            autoComplete="off"
            className="min-w-full flex-1 sm:min-w-48"
            inputClassName="font-mono"
            description="Sent as Authorization: Bearer …; encrypted at rest and never shown again."
            autoFocus
          />
        )}
      </tokenForm.AppField>
      <tokenForm.AppForm>
        <tokenForm.SubmitButton pendingLabel="Saving…">Save token</tokenForm.SubmitButton>
      </tokenForm.AppForm>
      {cancel}
    </form>
  ) : (
    <form className="grid max-w-2xl gap-3" noValidate onSubmit={submitHandler(headersForm)}>
      <headersForm.AppField name="headers">{() => <HeadersField />}</headersForm.AppField>
      <div className="flex gap-2">
        <headersForm.AppForm>
          <headersForm.SubmitButton pendingLabel="Saving…">Save headers</headersForm.SubmitButton>
        </headersForm.AppForm>
        {cancel}
      </div>
    </form>
  );
}

const methodDetails: Readonly<Record<Resource.PersonalKind, string>> = {
  oauth: "Sign in with your own account; agx hub keeps and refreshes the token.",
  bearer: "Paste a token of your own, such as a personal access token.",
  headers: "Enter the headers the server expects, such as an API key header.",
};

const enterLabels: Readonly<Record<"bearer" | "headers", { readonly enter: string; readonly replace: string }>> = {
  bearer: { enter: "Enter token", replace: "Replace token" },
  headers: { enter: "Enter headers", replace: "Replace headers" },
};

/**
 * Where the user's connections to a server stand, compactly: the one connection's state (named unless it is
 * `default`), or how many are connected.
 */
export function ServerStatus({ server }: { readonly server: Credential.ServerConnections }) {
  const [only, ...others] = server.connections;
  if (only === undefined || others.length === 0) {
    return (
      <span className="inline-flex items-center gap-1.5">
        {only === undefined || only.name === defaultConnection ? null : (
          <span className="font-mono text-xs">{only.name}</span>
        )}
        <StatusBadge status={only?.status ?? "not_connected"} />
      </span>
    );
  }
  const connected = server.connections.filter((connection) => connection.status === "connected").length;
  return (
    <span className="text-xs text-muted-foreground">
      {server.connections.length} connections · {connected} connected
    </span>
  );
}

/**
 * How agx hub reaches a server for the user while their `default` connection is not signed in, when it reaches it at
 * all: a shared credential, or anonymously. Nothing once it is signed in; its row says so.
 */
export function fallbackNote(server: Credential.ServerConnections): string | undefined {
  if (connectionNamed(server)?.status === "connected") {
    return undefined;
  }
  if (server.shared !== null) {
    return `Until your default connection signs in, agx hub uses the shared credential ${server.shared}.`;
  }
  return server.anonymous ? "Until your default connection signs in, agx hub reaches it anonymously." : undefined;
}

/** Starts signing one of the user's connections to a server in with an OAuth method. */
const startSignIn = (
  signIn: SignIn,
  resourceId: Resource.ResourceId,
  connection: Resource.ConnectionName,
  method: Credential.ConnectionMethod,
  returnTo: string,
) =>
  signIn.start({
    target: SignInTarget.Connection({ resourceId, connection }),
    method: method.key,
    redirect: method.redirect ?? "hub",
    authorize: () =>
      runtime.runPromise(Connections.authorize(resourceId, connection, { method: method.key, returnTo })),
    registerAgain: () =>
      runtime.runPromise(
        Connections.authorize(resourceId, connection, { method: method.key, returnTo, registerAgain: true }),
      ),
  });

/** Whether `signIn` is about the user's connection of this name, with this method when one is given. */
const signingIn = (signIn: SignIn, name: Resource.ConnectionName, method?: string) => {
  const target = signIn.request?.target;
  return (
    target !== undefined &&
    SignInTarget.$is("Connection")(target) &&
    target.connection === name &&
    (method === undefined || signIn.request?.method === method)
  );
};

/**
 * The actions of the personal methods for the user's connection of `name` (made by its first sign-in or saved secret):
 * a sign-in button per OAuth method, an enter-or-replace button per secret method, gone while its form is open (the
 * form has its own Cancel). Without a `name` yet (one being
 * typed), `choose` gives it, or nothing while it is not valid.
 */
function MethodActions({
  server,
  name,
  connection,
  returnTo,
  signIn,
  entering,
  onEnter,
  choose = () => undefined,
  size = "sm",
}: {
  readonly server: Credential.ServerConnections;
  readonly name: Resource.ConnectionName | undefined;
  readonly connection: Credential.Connection | undefined;
  readonly returnTo: string;
  readonly signIn: SignIn;
  readonly entering: "bearer" | "headers" | undefined;
  readonly onEnter: (kind: "bearer" | "headers") => void;
  readonly choose?: () => Resource.ConnectionName | undefined;
  readonly size?: "xs" | "sm";
}) {
  const connected = connection?.status === "connected";
  return server.methods.map((method) => {
    const current = connection?.method === method.key && connection.status !== "not_connected";
    if (method.kind === "oauth") {
      return (
        <SignInButton
          key={method.key}
          signIn={signIn}
          mine={name !== undefined && signingIn(signIn, name, method.key)}
          again={current}
          label={method.label}
          variant={connected ? "outline" : "default"}
          size={size}
          onClick={() => {
            const chosen = name ?? choose();
            if (chosen !== undefined) {
              startSignIn(signIn, server.resourceId, chosen, method, returnTo);
            }
          }}
        />
      );
    }
    const kind = method.kind;
    if (entering === kind) {
      return null;
    }
    return (
      <Button
        key={method.key}
        type="button"
        size={size}
        variant={connected ? "outline" : "default"}
        onClick={() => {
          if (name !== undefined || choose() !== undefined) {
            onEnter(kind);
          }
        }}
      >
        <KeyRound />
        {current ? enterLabels[kind].replace : enterLabels[kind].enter}
      </Button>
    );
  });
}

/** The name a connection gets when none is typed: `account-<n>`, the lowest `n` from 2 not taken. */
const freeName = (taken: ReadonlyArray<string>): Resource.ConnectionName => {
  let n = 2;
  while (taken.includes(`account-${n}`)) {
    n += 1;
  }
  return Resource.ConnectionName.make(`account-${n}`);
};

const nameRule = (name: string, taken: ReadonlyArray<string>) =>
  name === ""
    ? undefined
    : !Resource.isConnectionName(name)
      ? "Use 1 to 32 lowercase letters, digits and dashes, starting with a letter or digit"
      : taken.includes(name)
        ? "You have a connection with this name already"
        : undefined;

const nameForm = (taken: ReadonlyArray<string>) =>
  formSchema({ name: Schema.String }, (value) => {
    const problem = nameRule(value.name, taken);
    return [[["name"], problem === undefined, problem ?? ""]];
  });

/** A connection's line: its name, state and note on the left, its actions on the right, and what opens under it. */
function Row({
  head,
  actions,
  handle,
  children,
}: {
  readonly head: ReactNode;
  readonly actions: ReactNode;
  /** What the row is dragged by, in its left padding, which it widens. */
  readonly handle?: ReactNode;
  readonly children?: ReactNode;
}) {
  return (
    <div className={cn("relative grid gap-1.5 py-2 pr-4", handle === undefined ? "pl-4" : "pl-9")}>
      {handle}
      <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
        <div className="flex min-w-0 flex-1 flex-wrap items-center gap-x-2 gap-y-1">{head}</div>
        <div className="flex flex-wrap items-center gap-1.5">{actions}</div>
      </div>
      {children}
    </div>
  );
}

function RowName({ name }: { readonly name: Resource.ConnectionName }) {
  return <span className="font-mono text-sm font-medium">{name}</span>;
}

const defaultNote = <span className="text-xs text-muted-foreground">used unless a rule names another</span>;

/** One of the user's connections to a server: its state, its methods' actions, and renaming or deleting it. */
function ConnectionRow({
  server,
  connection,
  returnTo,
  signIn,
  handle,
  onMove,
}: {
  readonly server: Credential.ServerConnections;
  readonly connection: Credential.Connection;
  readonly returnTo: string;
  readonly signIn: SignIn;
  readonly handle?: ReactNode;
  /** Moves the connection one place up (`-1`) or down (`1`); absent while it is the only one. */
  readonly onMove?: ((by: -1 | 1) => void) | undefined;
}) {
  const [renaming, setRenaming] = useState(false);
  const [deleting, setDeleting] = useState<Credential.Connection | undefined>(undefined);
  const [entering, setEntering] = useState<"bearer" | "headers" | undefined>(undefined);
  const rename = useMutation({
    meta: { error: { title: "Could not rename the connection" }, invalidates: connectionChanges },
    mutationFn: (name: Resource.ConnectionName) =>
      runtime.runPromise(Connections.rename(server.resourceId, connection.name, name)),
  });
  const renameForm = useAppForm({
    defaultValues: { name: connection.name },
    validators: {
      onChange: nameForm(server.connections.map((other) => other.name).filter((name) => name !== connection.name)),
    },
    onSubmit: ({ value }) =>
      rename.mutateAsync(Resource.ConnectionName.make(value.name)).then(
        () => setRenaming(false),
        () => undefined,
      ),
  });
  const lastError = connection.credential.oauth?.lastError ?? null;
  const connected = connection.status === "connected";
  const index = server.connections.findIndex((other) => other.name === connection.name);
  return (
    <Row
      handle={renaming ? undefined : handle}
      head={
        renaming ? (
          <form className="flex flex-wrap items-start gap-2" noValidate onSubmit={submitHandler(renameForm)}>
            <renameForm.AppField name="name">
              {(field) => (
                <field.TextField
                  aria-label="New name"
                  autoComplete="off"
                  inputClassName="h-6 w-48 font-mono text-xs"
                  transform={(value) => value.trim().toLowerCase()}
                  autoFocus
                />
              )}
            </renameForm.AppField>
            <renameForm.AppForm>
              <renameForm.SubmitButton size="xs" pendingLabel="Renaming…">
                Rename
              </renameForm.SubmitButton>
            </renameForm.AppForm>
            <Button type="button" size="xs" variant="ghost" onClick={() => setRenaming(false)}>
              Cancel
            </Button>
          </form>
        ) : (
          <>
            <RowName name={connection.name} />
            <StatusBadge status={connection.status} />
            {connection.name === defaultConnection ? defaultNote : null}
          </>
        )
      }
      actions={
        <>
          {connected ? null : (
            <MethodActions
              server={server}
              name={connection.name}
              connection={connection}
              returnTo={returnTo}
              signIn={signIn}
              entering={entering}
              onEnter={setEntering}
              size="xs"
            />
          )}
          <DropdownMenu>
            <DropdownMenuTrigger
              render={<Button size="icon-xs" variant="ghost" aria-label={`More for ${connection.name}`} />}
            >
              <MoreHorizontal />
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end" className="w-auto min-w-40">
              {connected
                ? server.methods.map((method) =>
                    method.kind === "oauth" ? (
                      <DropdownMenuItem
                        key={method.key}
                        disabled={signIn.busy}
                        onClick={() => startSignIn(signIn, server.resourceId, connection.name, method, returnTo)}
                      >
                        <LogIn />
                        {server.methods.length > 1 ? `Sign in again: ${method.label}` : "Sign in again"}
                      </DropdownMenuItem>
                    ) : (
                      <ReplaceSecretItem key={method.key} kind={method.kind} onSelect={setEntering} />
                    ),
                  )
                : null}
              <DropdownMenuItem onClick={() => setRenaming(true)}>
                <Pencil />
                Rename
              </DropdownMenuItem>
              {onMove === undefined ? null : (
                <>
                  <DropdownMenuItem disabled={index <= 0} onClick={() => onMove(-1)}>
                    <ArrowUp />
                    Move up
                  </DropdownMenuItem>
                  <DropdownMenuItem disabled={index >= server.connections.length - 1} onClick={() => onMove(1)}>
                    <ArrowDown />
                    Move down
                  </DropdownMenuItem>
                </>
              )}
              <DropdownMenuItem variant="destructive" onClick={() => setDeleting(connection)}>
                <Trash2 />
                Delete
              </DropdownMenuItem>
            </DropdownMenuContent>
          </DropdownMenu>
        </>
      }
    >
      {lastError === null ? null : (
        <span className="text-xs text-muted-foreground">Last refresh failed: {lastError}</span>
      )}
      {entering === undefined ? null : (
        <SecretForm
          resourceId={server.resourceId}
          connection={connection.name}
          kind={entering}
          onDone={() => setEntering(undefined)}
          onCancel={() => setEntering(undefined)}
        />
      )}
      {signingIn(signIn, connection.name) ? <SignInStatus signIn={signIn} /> : null}
      <ConfirmDialog
        value={deleting}
        onClose={() => setDeleting(undefined)}
        title={(current) => `Delete your connection ${current.name} to ${server.name}?`}
        description={() =>
          "agx hub forgets its token or sign-in, and rules that name it ask you to sign in again until you connect it anew."
        }
        confirmLabel="Delete"
        pendingLabel="Deleting…"
        errorTitle={() => "Could not delete the connection"}
        onConfirm={(current) => runtime.runPromise(Connections.disconnect(server.resourceId, current.name))}
        invalidates={connectionChanges}
      />
    </Row>
  );
}

/**
 * A connection the user does not have yet, made by its first sign-in or saved secret: of a given `name` (their first,
 * `default`, or one a link asked for), or of a name typed in. It goes once a connection of its name exists, which
 * then shows the sign-in in its own row: one sign-in shows in one place.
 */
function NewConnectionRow({
  server,
  name: given,
  returnTo,
  signIn,
  onCancel,
  onCreated = () => undefined,
}: {
  readonly server: Credential.ServerConnections;
  readonly name?: Resource.ConnectionName | undefined;
  readonly returnTo: string;
  readonly signIn: SignIn;
  readonly onCancel?: (() => void) | undefined;
  readonly onCreated?: (() => void) | undefined;
}) {
  const [chosen, setChosen] = useState<Resource.ConnectionName | undefined>(undefined);
  const [entering, setEntering] = useState<"bearer" | "headers" | undefined>(undefined);
  const names = server.connections.map((connection) => connection.name);
  const form = useAppForm({
    defaultValues: { name: "" },
    validators: { onChange: nameForm(names) },
    onSubmit: ({ value }) => setChosen(value.name === "" ? freeName(names) : Resource.ConnectionName.make(value.name)),
  });
  const name = given ?? chosen;
  const created = name !== undefined && names.includes(name);
  const announce = useEffectEvent(onCreated);
  useEffect(() => {
    if (created) {
      announce();
    }
  }, [created]);
  if (created) {
    return null;
  }
  // The popup has to open in the click itself: the typed name is checked here, not by an asynchronous submit.
  const choose = () => {
    const typed = form.state.values.name;
    if (nameRule(typed, names) !== undefined) {
      void form.handleSubmit();
      return undefined;
    }
    const valid = typed === "" ? freeName(names) : Resource.ConnectionName.make(typed);
    setChosen(valid);
    return valid;
  };
  return (
    <Row
      head={
        name === undefined ? (
          <form className="grid gap-1" noValidate onSubmit={submitHandler(form)}>
            <form.AppField name="name">
              {(field) => (
                <field.TextField
                  aria-label="New connection's name"
                  placeholder={`Name (${freeName(names)} if left empty)`}
                  autoComplete="off"
                  inputClassName="h-6 w-56 font-mono text-xs"
                  transform={(value) => value.trim().toLowerCase()}
                  autoFocus
                />
              )}
            </form.AppField>
          </form>
        ) : (
          <>
            <RowName name={name} />
            <StatusBadge status="not_connected" />
            {name === defaultConnection ? defaultNote : null}
          </>
        )
      }
      actions={
        <>
          <MethodActions
            server={server}
            name={name}
            connection={undefined}
            returnTo={returnTo}
            signIn={signIn}
            entering={entering}
            onEnter={setEntering}
            choose={choose}
            size="xs"
          />
          {onCancel === undefined || entering !== undefined ? null : (
            <Button
              type="button"
              size="xs"
              variant="ghost"
              onClick={() => {
                if (name !== undefined && signingIn(signIn, name)) {
                  signIn.cancel();
                }
                onCancel();
              }}
            >
              Cancel
            </Button>
          )}
        </>
      }
    >
      {name === undefined ? (
        <p className="text-xs text-muted-foreground">
          One per account, such as work or a client&apos;s name. A rule turns the server on with a connection by name;
          with two on, tools are named {`${server.resourceId}-<connection>__<tool>`}.
        </p>
      ) : null}
      {name === undefined || entering === undefined ? null : (
        <SecretForm
          resourceId={server.resourceId}
          connection={name}
          kind={entering}
          onCancel={onCancel ?? (() => setEntering(undefined))}
        />
      )}
      {name !== undefined && signingIn(signIn, name) ? <SignInStatus signIn={signIn} /> : null}
    </Row>
  );
}

/** What each of a server's personal methods does, said once for all of its connections; by name when there are several. */
function methodsNote(server: Credential.ServerConnections): string {
  const [only, ...others] = server.methods;
  return only !== undefined && others.length === 0
    ? methodDetails[only.kind]
    : server.methods.map((method) => `${method.label}: ${methodDetails[method.kind]}`).join(" ");
}

/**
 * Opens the row that names another connection to a server, from the header above its `ServerConnect`: the one way to
 * add one. Nothing while the user has no connection to it (their first, `default`, has its row already) or while the
 * row is open.
 */
export function AddConnectionButton({
  resourceId,
  adding,
  onAdd,
}: {
  readonly resourceId: Resource.ResourceId;
  readonly adding: boolean;
  readonly onAdd: () => void;
}) {
  const connections = useQuery(Api.connections);
  const server = connections.data?.find((candidate) => candidate.resourceId === resourceId);
  if (server === undefined || server.connections.length === 0 || adding) {
    return null;
  }
  return (
    <Button size="sm" variant="outline" onClick={onAdd}>
      <Plus />
      Add connection
    </Button>
  );
}

/** `names` with the one at `from` put before the one at `before` (`names.length`: last). */
const moved = (
  names: ReadonlyArray<Resource.ConnectionName>,
  from: number,
  before: number,
): ReadonlyArray<Resource.ConnectionName> => {
  const name = names[from];
  if (name === undefined) {
    return names;
  }
  const rest = names.filter((_, index) => index !== from);
  const at = before > from ? before - 1 : before;
  return [...rest.slice(0, at), name, ...rest.slice(at)];
};

/**
 * Puts the user's connections to a server in an order: at once in the cached list, then on the server, whose answer
 * (or, failing, the list as it was) the refresh brings.
 */
const useReorder = (resourceId: Resource.ResourceId) => {
  const queryClient = useQueryClient();
  return useMutation({
    meta: { invalidates: connectionChanges },
    // The new order shows in the same render as the drop: a refetch still under way is dropped after it.
    onMutate: (names: ReadonlyArray<Resource.ConnectionName>) => {
      void queryClient.cancelQueries({ queryKey: Api.connections.queryKey });
      queryClient.setQueryData(Api.connections.queryKey, (servers) =>
        servers?.map((server) =>
          server.resourceId === resourceId
            ? {
                ...server,
                connections: names.flatMap((name) => {
                  const found = connectionNamed(server, name);
                  return found === undefined ? [] : [found];
                }),
              }
            : server,
        ),
      );
    },
    mutationFn: (names: ReadonlyArray<Resource.ConnectionName>) =>
      runtime.runPromise(Connections.reorder(resourceId, names)),
  });
};

/** Drags start once the pointer moves a little, so a click on the handle stays a click. */
const dragActivation = { distance: 4 };

/** The dragged row's copy stays in the list: on its vertical axis, within the rows. */
const dragModifiers = [restrictToVerticalAxis, restrictToParentElement];

/** How a dropped row settles into its place. */
const dropAnimation: DropAnimation = {
  duration: 180,
  easing: "cubic-bezier(0.2, 0, 0, 1)",
  sideEffects: defaultDropAnimationSideEffects({ styles: { active: { opacity: "0.4" } } }),
};

/**
 * The rows of the user's connections to a server, and, while `adding`, the row naming another. A connection asked for
 * that the user does not have yet (`wanted`), or their first one, has a row too: its first sign-in makes it. With
 * several, a row is dragged by its handle: a copy follows the pointer within the rows, the row itself, faded, moves to
 * where it would land while the others slide aside, and the new order is kept at once (`useReorder`).
 */
function ConnectionRows({
  server,
  wanted,
  returnTo,
  signIn,
  adding,
  onAddingChange,
}: {
  readonly server: Credential.ServerConnections;
  readonly wanted: Resource.ConnectionName | undefined;
  readonly returnTo: string;
  readonly signIn: SignIn;
  readonly adding: boolean;
  readonly onAddingChange: (adding: boolean) => void;
}) {
  const stored = server.connections.map((connection) => connection.name);
  // The order just placed shows in the render of the drop itself, which the drop animation lands in; the cached list
  // catches up a moment later (query updates notify on the next tick), and the server's answer replaces both.
  const [placed, setPlaced] = useState<ReadonlyArray<Resource.ConnectionName> | undefined>(undefined);
  const names =
    placed !== undefined && placed.length === stored.length && placed.every((name) => stored.includes(name))
      ? placed
      : stored;
  const connections = names.flatMap((name) => {
    const found = connectionNamed(server, name);
    return found === undefined ? [] : [found];
  });
  const first =
    wanted !== undefined && !names.includes(wanted)
      ? wanted
      : server.connections.length === 0
        ? defaultConnection
        : undefined;
  const reorder = useReorder(server.resourceId);
  const [dragged, setDragged] = useState<Resource.ConnectionName | undefined>(undefined);
  const sensors = useSensors(
    useSensor(PointerSensor, { activationConstraint: dragActivation }),
    useSensor(KeyboardSensor, { coordinateGetter: sortableKeyboardCoordinates }),
  );
  const movable = names.length > 1;
  const commit = (order: ReadonlyArray<Resource.ConnectionName>) => {
    setPlaced(order);
    reorder.mutate(order, { onSettled: () => setPlaced(undefined) });
  };
  const place = (from: number, before: number) => {
    const order = moved(names, from, before);
    if (order.some((name, index) => name !== names[index])) {
      commit(order);
    }
  };
  const nameOf = (id: UniqueIdentifier) => names.find((name) => name === id);
  const onDragEnd = ({ active, over }: DragEndEvent) => {
    setDragged(undefined);
    const activeName = nameOf(active.id);
    const overName = over === null ? undefined : nameOf(over.id);
    const from = activeName === undefined ? -1 : names.indexOf(activeName);
    const to = overName === undefined ? -1 : names.indexOf(overName);
    if (from !== -1 && to !== -1 && from !== to) {
      commit(arrayMove([...names], from, to));
    }
  };
  const draggedConnection = dragged === undefined ? undefined : connectionNamed(server, dragged);
  return (
    <>
      {names.length === 0 ? null : (
        <DndContext
          sensors={sensors}
          collisionDetection={closestCenter}
          modifiers={dragModifiers}
          onDragStart={({ active }) => setDragged(nameOf(active.id))}
          onDragEnd={onDragEnd}
          onDragCancel={() => setDragged(undefined)}
        >
          <SortableContext items={[...names]} strategy={verticalListSortingStrategy}>
            <div className="relative">
              {connections.map((connection, index) => (
                <SortableConnection key={connection.name} name={connection.name} movable={movable}>
                  {(handle) => (
                    <ConnectionRow
                      server={server}
                      connection={connection}
                      returnTo={returnTo}
                      signIn={signIn}
                      onMove={movable ? (by) => place(index, by < 0 ? index - 1 : index + 2) : undefined}
                      handle={handle}
                    />
                  )}
                </SortableConnection>
              ))}
              <DragOverlay dropAnimation={dropAnimation}>
                {draggedConnection === undefined ? null : (
                  <div className="rounded-md border bg-card shadow-lg ring-1 ring-primary/20">
                    <Row
                      handle={<DragHandle />}
                      head={
                        <>
                          <RowName name={draggedConnection.name} />
                          <StatusBadge status={draggedConnection.status} />
                        </>
                      }
                      actions={null}
                    />
                  </div>
                )}
              </DragOverlay>
            </div>
          </SortableContext>
        </DndContext>
      )}
      {first === undefined ? null : (
        <NewConnectionRow key={first} server={server} name={first} returnTo={returnTo} signIn={signIn} />
      )}
      {adding && server.connections.length > 0 ? (
        <NewConnectionRow
          server={server}
          returnTo={returnTo}
          signIn={signIn}
          onCancel={() => onAddingChange(false)}
          onCreated={() => onAddingChange(false)}
        />
      ) : null}
    </>
  );
}

/** One connection's place among the sortable rows: it slides aside for a dragged row, and fades while it is that row. */
function SortableConnection({
  name,
  movable,
  children,
}: {
  readonly name: Resource.ConnectionName;
  readonly movable: boolean;
  readonly children: (handle: ReactNode) => ReactNode;
}) {
  const { attributes, listeners, setNodeRef, setActivatorNodeRef, transform, transition, isDragging } = useSortable({
    id: name,
    disabled: !movable,
  });
  return (
    <div
      ref={setNodeRef}
      style={{ transform: CSS.Translate.toString(transform), transition }}
      className={cn("group/row relative border-t bg-card first:border-t-0", isDragging ? "z-10 opacity-40" : "")}
    >
      {children(
        movable ? (
          <DragHandle ref={setActivatorNodeRef} label={`Move ${name}`} {...attributes} {...listeners} />
        ) : undefined,
      )}
    </div>
  );
}

/** What a row is dragged by, in its left padding. */
function DragHandle({ label, ...props }: ComponentProps<"button"> & { readonly label?: string }) {
  return (
    <button
      type="button"
      aria-label={label}
      title="Drag to reorder"
      className="absolute inset-y-1 left-1 flex w-7 cursor-grab touch-none items-center justify-center rounded-md text-muted-foreground/60 transition-colors group-hover/row:text-muted-foreground hover:bg-muted hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none active:cursor-grabbing"
      {...props}
    >
      <GripVertical className="size-4" />
    </button>
  );
}

function FallbackNote({
  server,
  className,
}: {
  readonly server: Credential.ServerConnections;
  readonly className?: string;
}) {
  const fallback = fallbackNote(server);
  if (fallback === undefined) {
    return null;
  }
  return (
    <p className={cn("flex items-center gap-2 text-xs text-muted-foreground", className)}>
      {server.shared === null ? <Globe className="size-3.5 shrink-0" /> : <UsersRound className="size-3.5 shrink-0" />}
      {fallback}
    </p>
  );
}

const noPersonalMethod = "This server takes no personal sign-in: agx hub reaches it the same way for everyone.";

/**
 * The user's connections to a server, one line each with its state and its methods' actions, and, while `adding`, a
 * row naming another (opened by `AddConnectionButton` in the header above). For a card of its own (an add-server
 * step); elsewhere a server's connections are a `ServerConnectionsCard`. `returnTo` is the page the OAuth sign-in
 * window links back to; `connection` names a connection to start with, made when the user has none of that name (a
 * harness's sign-in link for it, say).
 */
export function ServerConnect({
  resourceId,
  returnTo,
  emptyHint,
  connection: wanted,
  adding,
  onAddingChange,
}: {
  readonly resourceId: Resource.ResourceId;
  readonly returnTo: string;
  /** What to say when the server allows no personal method. */
  readonly emptyHint?: ReactNode;
  readonly connection?: Resource.ConnectionName | undefined;
  readonly adding: boolean;
  readonly onAddingChange: (adding: boolean) => void;
}) {
  const connections = useQuery(Api.connections);
  // Here, not in a row: a first sign-in makes the connection, whose row then shows the sign-in.
  const signIn = useSignIn();
  if (connections.isPending) {
    return <Skeleton className="h-16 w-full" />;
  }
  const server = connections.data?.find((candidate) => candidate.resourceId === resourceId);
  if (server === undefined) {
    return (
      <>
        <LoadAlert query={connections} what="your connections" />
        {connections.isSuccess ? (
          <p className="text-sm text-muted-foreground">{emptyHint ?? noPersonalMethod}</p>
        ) : null}
      </>
    );
  }
  return (
    <div className="grid gap-2">
      <p className="text-xs text-muted-foreground">{methodsNote(server)}</p>
      <div className="-mx-4 divide-y">
        <ConnectionRows
          server={server}
          wanted={wanted}
          returnTo={returnTo}
          signIn={signIn}
          adding={adding}
          onAddingChange={onAddingChange}
        />
      </div>
      <FallbackNote server={server} />
    </div>
  );
}

/**
 * One server's card of the user's connections. Its header: the title (the server's name unless given) with where the
 * connections stand, what the server's sign-in method does, Add connection and any `actions` (a link to the server, say).
 * Its body: the connections' rows, divided. `returnTo` and `connection` are as for `ServerConnect`.
 */
export function ServerConnectionsCard({
  resourceId,
  returnTo,
  title,
  actions,
  connection: wanted,
  highlighted = false,
}: {
  readonly resourceId: Resource.ResourceId;
  readonly returnTo: string;
  readonly title?: string | undefined;
  readonly actions?: ReactNode;
  readonly connection?: Resource.ConnectionName | undefined;
  readonly highlighted?: boolean;
}) {
  const [adding, setAdding] = useState(false);
  const connections = useQuery(Api.connections);
  // Here, not in a row: a first sign-in makes the connection, whose row then shows the sign-in.
  const signIn = useSignIn();
  const server = connections.data?.find((candidate) => candidate.resourceId === resourceId);
  const heading = title ?? server?.name ?? resourceId;
  return (
    <Card role="region" aria-label={heading} className={cn("gap-0 py-0", highlighted ? "ring-2 ring-primary/40" : "")}>
      <CardHeader className="gap-y-0.5 py-3">
        <CardTitle className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-0.5">
          <span className="min-w-0 truncate">{heading}</span>
          {server === undefined ? null : <InfoTip label={`How ${heading} connects`}>{methodsNote(server)}</InfoTip>}
          {server === undefined ? null : <ServerStatus server={server} />}
        </CardTitle>
        {server === undefined && connections.isSuccess ? (
          <CardDescription className="text-xs">{noPersonalMethod}</CardDescription>
        ) : null}
        <CardAction className="flex items-center gap-1">
          {server === undefined || server.connections.length === 0 || adding ? null : (
            <Button size="sm" variant="outline" onClick={() => setAdding(true)}>
              <Plus />
              Add connection
            </Button>
          )}
          {actions}
        </CardAction>
      </CardHeader>
      {connections.isPending ? (
        <CardContent className="border-t py-3">
          <Skeleton className="h-8 w-full" />
        </CardContent>
      ) : server === undefined ? (
        connections.isError ? (
          <CardContent className="border-t py-3">
            <LoadAlert query={connections} what="your connections" />
          </CardContent>
        ) : null
      ) : (
        <CardContent className="divide-y border-t px-0">
          <ConnectionRows
            server={server}
            wanted={wanted}
            returnTo={returnTo}
            signIn={signIn}
            adding={adding}
            onAddingChange={setAdding}
          />
          <FallbackNote server={server} className="px-4 py-2" />
        </CardContent>
      )}
    </Card>
  );
}

function ReplaceSecretItem({
  kind,
  onSelect,
}: {
  readonly kind: "bearer" | "headers";
  readonly onSelect: (kind: "bearer" | "headers") => void;
}) {
  return (
    <DropdownMenuItem onClick={() => onSelect(kind)}>
      <KeyRound />
      {enterLabels[kind].replace}
    </DropdownMenuItem>
  );
}
