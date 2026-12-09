/**
 * A credential made or edited in a dialog: its name, owner and secret. Shared (the organization's or a team's, which
 * owners and admins make), or a personal Git credential (`Me`): a token or headers of one's own, which only one's own
 * skill sources fetch with. The secret stays sealed unless it is replaced; an OAuth credential signs in from here.
 */
import * as Credential from "@agx-hub/domain/Credential";
import * as Resource from "@agx-hub/domain/Resource";
import { useMutation, useQuery } from "@tanstack/react-query";
import * as Match from "effect/Match";
import * as Schema from "effect/Schema";
import { CircleAlert } from "lucide-react";
import { useState } from "react";
import * as Api from "#/api/Api.ts";
import { useManages } from "#/components/config.tsx";
import { StatusBadge } from "#/components/connection-state.tsx";
import { filled, formSchema, submitHandler, useAppForm, useFieldContext } from "#/components/form.tsx";
import { blankHeaders, HeaderRows, headersOf, headersProblem, HeadersField } from "#/components/headers-field.tsx";
import { SignInButton, SignInStatus, SignInTarget, useSignIn } from "#/components/oauth-connect.tsx";
import {
  blankOAuth,
  OAuthFields,
  oauthSettingsOf,
  oauthValuesOf,
  OAuthValuesSchema,
} from "#/components/oauth-fields.tsx";
import type { OAuthValues } from "#/components/oauth-fields.tsx";
import { Alert, AlertDescription, AlertTitle } from "#/components/ui/alert.tsx";
import { DialogBody, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "#/components/ui/dialog.tsx";

const kindOptions: ReadonlyArray<{ readonly value: Credential.CredentialKind; readonly label: string }> = [
  { value: "bearer", label: "Bearer token" },
  { value: "headers", label: "Headers" },
  { value: "oauth", label: "OAuth sign-in" },
  { value: "none", label: "None" },
];
const allKinds = kindOptions.map((option) => option.value);

const isHttpUrl = Schema.is(Resource.HttpUrl);

/** What a personal credential bound to no server may be: a Git token or headers. */
const personalKinds: ReadonlySet<Credential.CredentialKind> = new Set(["bearer", "headers"]);

/** A personal Git credential: the user's own, bound to no server (connections are). */
export const isPersonalGit = (credential: Credential.Credential): boolean =>
  Credential.Owner.guards.User(credential.owner) && credential.resourceId === null;

const SharedCredential = formSchema(
  {
    name: Schema.String,
    /** \`me\` (a personal Git credential), \`org\`, or a team's ID. */
    owner: Schema.String,
    kind: Credential.CredentialKind,
    token: Schema.String,
    headers: HeaderRows,
    serverUrl: Schema.String,
    oauth: OAuthValuesSchema,
    clientSecret: Schema.String,
    /** Editing: whether the secret (or OAuth configuration) is replaced; creating always sets one. */
    replace: Schema.Boolean,
  },
  (value) => {
    const problem = value.replace && value.kind === "headers" ? headersProblem(value.headers) : undefined;
    return [
      [["name"], filled(value.name), "Give it a name"],
      [["token"], !value.replace || value.kind !== "bearer" || filled(value.token), "Enter the token"],
      [["headers"], problem === undefined, problem ?? ""],
      [
        ["serverUrl"],
        !value.replace || value.kind !== "oauth" || isHttpUrl(value.serverUrl.trim()),
        "Use an http:// or https:// URL",
      ],
    ];
  },
);
type SharedCredentialValues = typeof SharedCredential.Type;

const secretOf = (values: SharedCredentialValues): Credential.SecretInput =>
  Match.value(values.kind).pipe(
    Match.when("none", () => Credential.SecretInput.cases.None.make({})),
    Match.when("bearer", () => Credential.SecretInput.cases.Bearer.make({ token: values.token.trim() })),
    Match.when("headers", () => Credential.SecretInput.cases.Headers.make({ headers: headersOf(values.headers) })),
    Match.when("oauth", () =>
      Credential.SecretInput.cases.OAuth.make({
        serverUrl: values.serverUrl.trim(),
        settings: oauthSettingsOf(values.oauth),
        clientSecret: values.clientSecret.trim() === "" ? null : values.clientSecret.trim(),
      }),
    ),
    Match.exhaustive,
  );

function OAuthField() {
  const field = useFieldContext<OAuthValues>();
  return <OAuthFields values={field.state.value} onChange={(values) => field.handleChange(values)} />;
}

const sharedDefaults = (credential: Credential.Credential | undefined, owner: string): SharedCredentialValues => ({
  name: credential?.name ?? "",
  owner:
    credential === undefined
      ? owner
      : Credential.Owner.match(credential.owner, { Org: () => "org", Team: ({ teamId }) => teamId, User: () => "me" }),
  kind: credential?.kind ?? "bearer",
  token: "",
  headers:
    credential === undefined || credential.headerNames.length === 0
      ? [...blankHeaders]
      : credential.headerNames.map((name) => ({ name, value: "" })),
  serverUrl: credential?.oauth?.serverUrl ?? "",
  oauth:
    credential?.oauth === null || credential?.oauth === undefined
      ? blankOAuth
      : oauthValuesOf(credential.oauth.settings),
  clientSecret: "",
  replace: credential === undefined,
});

/** Where an OAuth credential stands, and signing it in (again) from its edit dialog. */
function OAuthSignIn({
  credential,
  oauth,
}: {
  readonly credential: Credential.Credential;
  readonly oauth: Credential.OAuthState;
}) {
  const signIn = useSignIn();
  const startSignIn = () =>
    signIn.start({
      target: SignInTarget.Credential({ credentialId: credential.id }),
      redirect: oauth.settings.redirect,
      authorize: () =>
        Api.run((api) => api.credentials.authorize({ params: { credentialId: credential.id }, payload: {} })),
    });
  return (
    <div className="grid gap-2 rounded-lg border px-3 py-2.5">
      <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
        <div className="grid min-w-0 flex-1 gap-0.5">
          <StatusBadge status={oauth.connected ? "connected" : "not_connected"} />
          <span className="text-xs text-muted-foreground">
            {oauth.connected
              ? "Sign in again to replace its tokens, e.g. with another account or new scopes."
              : "Sign in to give it tokens; until then the servers that use it fail."}
          </span>
        </div>
        <SignInButton signIn={signIn} mine again={oauth.connected} variant="outline" onClick={startSignIn} />
      </div>
      <SignInStatus signIn={signIn} />
    </div>
  );
}

/**
 * A new credential, or one being edited: its name, and its secret replaced only when asked to (it stays sealed
 * otherwise). With `personal`, a new one may be the user's own Git credential, the only kind members make. An OAuth credential signs in again from here; a changed OAuth configuration drops its tokens, so it
 * signs in again after saving.
 */
export function SharedCredentialForm({
  credential,
  onSaved,
  kinds = allKinds,
  description,
  personal = false,
}: {
  readonly credential: Credential.Credential | undefined;
  readonly onSaved: (saved: Credential.Credential) => void;
  /** The kinds a new one may be; the first is the default. */
  readonly kinds?: ReadonlyArray<Credential.CredentialKind>;
  readonly description?: string | undefined;
  /** Offer "Only me", a personal Git credential, as the owner; the default for members. */
  readonly personal?: boolean | undefined;
}) {
  const teams = useQuery(Api.teams);
  const manages = useManages();
  const save = useMutation({
    meta: {
      error: { title: credential !== undefined ? "Could not save the credential" : "Could not create the credential" },
      invalidates: [Api.keys.credentials, Api.keys.connections],
    },
    mutationFn: (values: SharedCredentialValues) => {
      if (credential !== undefined) {
        return Api.run((api) =>
          api.credentials.update({
            params: { credentialId: credential.id },
            payload: { name: values.name.trim(), secret: values.replace ? secretOf(values) : null },
          }),
        );
      }
      const team = (teams.data ?? []).find((candidate) => candidate.id === values.owner);
      return Api.run((api) =>
        api.credentials.create({
          payload: {
            name: values.name.trim(),
            owner:
              values.owner === "me"
                ? Credential.NewOwner.cases.Me.make({})
                : team === undefined
                  ? Credential.NewOwner.cases.Org.make({})
                  : Credential.NewOwner.cases.Team.make({ teamId: team.id }),
            secret: secretOf(values),
          },
        }),
      );
    },
  });
  const [defaultValues] = useState(() => ({
    ...sharedDefaults(credential, personal && !manages ? "me" : "org"),
    kind: credential?.kind ?? kinds[0] ?? "bearer",
  }));
  const form = useAppForm({
    defaultValues,
    validators: { onChange: SharedCredential },
    onSubmit: ({ value }) => save.mutateAsync(value).then(onSaved, () => undefined),
  });
  const editing = credential !== undefined;

  return (
    <form className="contents" noValidate onSubmit={submitHandler(form)}>
      <DialogHeader>
        <DialogTitle className="break-words">
          {credential === undefined
            ? personal
              ? "New credential"
              : "New shared credential"
            : `Edit ${credential.name}`}
        </DialogTitle>
        {description === undefined ? null : <DialogDescription>{description}</DialogDescription>}
      </DialogHeader>
      <DialogBody>
        {credential?.oauth === null || credential?.oauth === undefined ? null : (
          <OAuthSignIn credential={credential} oauth={credential.oauth} />
        )}
        <div className="grid gap-4 sm:grid-cols-2">
          <form.AppField name="name">
            {(field) => <field.TextField label="Name" maxLength={200} autoFocus={!editing} />}
          </form.AppField>
          <form.AppField
            name="owner"
            listeners={{
              onChange: ({ value }) => {
                if (value === "me" && !personalKinds.has(form.getFieldValue("kind"))) {
                  form.setFieldValue("kind", "bearer");
                }
              },
            }}
          >
            {(field) => (
              <field.SelectField
                label={personal ? "Whose" : "Shared by"}
                disabled={editing}
                description={editing ? "Fixed once created." : undefined}
                options={[
                  ...(personal || field.state.value === "me"
                    ? [{ value: "me", label: "Only me", detail: "Fetches your own skill sources" }]
                    : []),
                  ...(manages || editing
                    ? [
                        { value: "org", label: "The organization" },
                        ...(teams.data ?? []).map((candidate) => ({
                          value: candidate.id,
                          label: `Team ${candidate.name}`,
                        })),
                      ]
                    : []),
                ]}
              />
            )}
          </form.AppField>
        </div>
        {editing ? (
          <form.AppField name="replace">
            {(field) => (
              <field.SwitchField
                label={credential.kind === "oauth" ? "Change the OAuth configuration" : "Replace the secret"}
                description={
                  credential.kind === "oauth"
                    ? "Saving a new configuration drops its tokens; sign in again afterwards."
                    : "Off: the stored secret stays as it is. It is never shown."
                }
              />
            )}
          </form.AppField>
        ) : null}
        <form.Subscribe selector={(state) => state.values.owner}>
          {(owner) =>
            owner === "me" && !editing ? (
              <Alert>
                <CircleAlert />
                <AlertTitle>A source fetched with it is yours</AlertTitle>
                <AlertDescription>
                  It reads what your account may read, so a skill source using it is personal: its skills are only yours
                  until an owner or admin shares them, and then everyone they share them with gets that content.
                </AlertDescription>
              </Alert>
            ) : null
          }
        </form.Subscribe>
        <form.Subscribe selector={(state) => ({ replace: state.values.replace, owner: state.values.owner })}>
          {({ replace, owner }) =>
            replace ? (
              <>
                <form.AppField name="kind">
                  {(field) => (
                    <field.SelectField
                      label="Kind"
                      options={kindOptions.filter(
                        (option) => kinds.includes(option.value) && (owner !== "me" || personalKinds.has(option.value)),
                      )}
                    />
                  )}
                </form.AppField>
                <form.Subscribe selector={(state) => state.values.kind}>
                  {(kind) => (
                    <>
                      {kind === "bearer" ? (
                        <form.AppField name="token">
                          {(field) => (
                            <field.TextField
                              label="Token"
                              type="password"
                              autoComplete="off"
                              inputClassName="font-mono"
                            />
                          )}
                        </form.AppField>
                      ) : null}
                      {kind === "headers" ? (
                        <form.AppField name="headers">{() => <HeadersField />}</form.AppField>
                      ) : null}
                      {kind === "oauth" ? (
                        <>
                          <form.AppField name="serverUrl">
                            {(field) => (
                              <field.TextField
                                label="MCP server URL"
                                inputClassName="font-mono"
                                placeholder="https://mcp.example.com/mcp"
                              />
                            )}
                          </form.AppField>
                          <form.AppField name="oauth">{() => <OAuthField />}</form.AppField>
                          <form.AppField name="clientSecret">
                            {(field) => (
                              <field.TextField
                                label="Client secret"
                                type="password"
                                autoComplete="off"
                                inputClassName="font-mono"
                                placeholder="only for a confidential client"
                                description="After creating it, sign in to fill it with tokens."
                              />
                            )}
                          </form.AppField>
                        </>
                      ) : null}
                    </>
                  )}
                </form.Subscribe>
              </>
            ) : null
          }
        </form.Subscribe>
      </DialogBody>
      <DialogFooter>
        <form.AppForm>
          <form.SubmitButton pendingLabel={editing ? "Saving…" : "Creating…"}>
            {editing ? "Save" : "Create"}
          </form.SubmitButton>
        </form.AppForm>
      </DialogFooter>
    </form>
  );
}
