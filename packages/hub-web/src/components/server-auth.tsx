/**
 * Which ways agx hub may authenticate to an MCP server: anonymously, with each person's own OAuth sign-in (one or
 * more configurations), token or headers, and with shared credentials of the organization or a team. A call takes
 * the person's own connection first, then a shared credential that applies to them, then no credential.
 */
import * as Credential from "@agx-hub/domain/Credential";
import * as Resource from "@agx-hub/domain/Resource";
import type * as ServerProbe from "@agx-hub/domain/ServerProbe";
import { useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import * as Effect from "effect/Effect";
import * as Match from "effect/Match";
import * as Schema from "effect/Schema";
import { Globe, KeyRound, LogIn, Plus, Trash2, UsersRound, X } from "lucide-react";
import { useId } from "react";
import type { ReactNode } from "react";
import * as Api from "#/api/Api.ts";
import { ComboboxControl } from "#/components/choice.tsx";
import { OAuthFields, oauthSettingsOf } from "#/components/oauth-fields.tsx";
import { changeSpec } from "#/components/server-tools.tsx";
import { Badge } from "#/components/ui/badge.tsx";
import { Button } from "#/components/ui/button.tsx";
import { Field, FieldDescription, FieldLabel } from "#/components/ui/field.tsx";
import { Input } from "#/components/ui/input.tsx";
import { Switch } from "#/components/ui/switch.tsx";

type McpSpec = typeof Resource.ResourceSpec.cases.McpServer.Type;

const OAuthMethodValues = Schema.Struct({
  key: Schema.String,
  /** Saved before: its key is what connections recorded, so it stays. */
  saved: Schema.Boolean,
  label: Schema.String,
  clientId: Schema.String,
  scopes: Schema.String,
  redirect: Resource.OAuthRedirect,
  loopbackPort: Schema.String,
  /** A new static client secret; empty keeps the stored one. */
  clientSecret: Schema.String,
  clearClientSecret: Schema.Boolean,
});
type OAuthMethodValues = typeof OAuthMethodValues.Type;

/** A server's auth methods as edited. */
export const AuthValues = Schema.Struct({
  none: Schema.Boolean,
  bearer: Schema.Boolean,
  headers: Schema.Boolean,
  oauth: Schema.Array(OAuthMethodValues),
  shared: Schema.Array(Schema.String),
});
export type AuthValues = typeof AuthValues.Type;

export const authValuesOf = (auth: Resource.McpAuth): AuthValues => ({
  none: auth.some(Resource.McpAuthMethod.guards.None),
  bearer: auth.some(Resource.McpAuthMethod.guards.Bearer),
  headers: auth.some(Resource.McpAuthMethod.guards.Headers),
  oauth: auth.flatMap((method): ReadonlyArray<OAuthMethodValues> =>
    Resource.McpAuthMethod.guards.OAuth(method)
      ? [
          {
            key: method.key,
            saved: true,
            label: method.label,
            clientId: method.settings.clientId ?? "",
            scopes: method.settings.scopes,
            redirect: method.settings.redirect,
            loopbackPort: String(method.settings.loopbackPort),
            clientSecret: "",
            clearClientSecret: false,
          },
        ]
      : [],
  ),
  shared: Resource.sharedCredentialIds(auth),
});

/** A new OAuth method, named after the authorization server when the probe found one. */
const newOAuthMethod = (taken: ReadonlyArray<string>, issuer: string | null): OAuthMethodValues => {
  const host = issuer === null || !URL.canParse(issuer) ? null : new URL(issuer).hostname;
  return {
    key: Resource.uniqueSlug("oauth", new Set(taken)),
    saved: false,
    label: host === null ? "OAuth sign-in" : `Sign in with ${host}`,
    clientId: "",
    scopes: "",
    redirect: "hub",
    loopbackPort: "3000",
    clientSecret: "",
    clearClientSecret: false,
  };
};

const authOf = (values: AuthValues): Resource.McpAuth => [
  ...(values.none ? [Resource.McpAuthMethod.cases.None.make({})] : []),
  ...values.oauth.map((method) =>
    Resource.McpAuthMethod.cases.OAuth.make({
      key: method.key,
      label: method.label.trim(),
      settings: oauthSettingsOf(method),
    }),
  ),
  ...(values.bearer ? [Resource.McpAuthMethod.cases.Bearer.make({})] : []),
  ...(values.headers ? [Resource.McpAuthMethod.cases.Headers.make({})] : []),
  ...values.shared.map((credentialId) => Resource.McpAuthMethod.cases.Shared.make({ credentialId })),
];

/** Why the methods cannot be saved, if they cannot. */
export const authProblem = (values: AuthValues): string | undefined => {
  const keys = values.oauth.map((method) => method.key);
  return authOf(values).length === 0
    ? "Allow at least one way in: a personal sign-in or secret, a shared credential, or no credential"
    : values.oauth.some((method) => method.label.trim() === "")
      ? "Name every OAuth sign-in"
      : new Set(keys).size === keys.length
        ? undefined
        : "Two OAuth sign-ins have the same key";
};

/** Writes a server's methods, then the static client secrets typed for its OAuth methods (never read back). */
export const saveAuth = (resource: Resource.Resource, spec: McpSpec, values: AuthValues) =>
  Api.run((api) =>
    Effect.gen(function* () {
      const saved = yield* api.resources.update({
        params: { resourceId: resource.id },
        payload: {
          name: resource.name,
          description: resource.description,
          spec: changeSpec(spec, { auth: authOf(values) }),
        },
      });
      yield* Effect.forEach(
        values.oauth.filter((method) => method.clientSecret.trim() !== "" || method.clearClientSecret),
        (method) =>
          api.servers.setClientSecret({
            params: { resourceId: resource.id },
            payload: {
              method: method.key,
              clientSecret: method.clientSecret.trim() === "" ? null : method.clientSecret.trim(),
            },
          }),
        { discard: true },
      );
      return saved;
    }),
  );

function Section({
  icon,
  title,
  description,
  children,
}: {
  readonly icon: ReactNode;
  readonly title: string;
  readonly description: ReactNode;
  readonly children: ReactNode;
}) {
  return (
    <section className="grid gap-3 rounded-xl border p-4">
      <div className="flex items-start gap-3">
        <span className="mt-0.5 flex size-8 shrink-0 items-center justify-center rounded-md bg-muted text-muted-foreground [&_svg]:size-4">
          {icon}
        </span>
        <div className="grid gap-0.5">
          <h3 className="text-sm font-medium">{title}</h3>
          <p className="text-sm text-muted-foreground">{description}</p>
        </div>
      </div>
      {children}
    </section>
  );
}

function SwitchRow({
  checked,
  onChange,
  label,
  description,
}: {
  readonly checked: boolean;
  readonly onChange: (checked: boolean) => void;
  readonly label: string;
  readonly description: string;
}) {
  const id = useId();
  return (
    <Field orientation="horizontal" className="items-start gap-3">
      <Switch id={id} checked={checked} onCheckedChange={onChange} />
      <div className="grid gap-0.5">
        <FieldLabel htmlFor={id} className="font-normal">
          {label}
        </FieldLabel>
        <FieldDescription className="text-xs">{description}</FieldDescription>
      </div>
    </Field>
  );
}

function OAuthMethodCard({
  method,
  onChange,
  onRemove,
  probe,
}: {
  readonly method: OAuthMethodValues;
  readonly onChange: (method: OAuthMethodValues) => void;
  readonly onRemove: () => void;
  readonly probe: ServerProbe.ProbedOAuth | null;
}) {
  const ids = { label: useId(), secret: useId() };
  const set = (patch: Partial<OAuthMethodValues>) => onChange({ ...method, ...patch });
  return (
    <div className="grid gap-3 rounded-lg border bg-muted/30 p-3">
      <div className="flex items-end gap-2">
        <Field className="flex-1 gap-1.5">
          <FieldLabel htmlFor={ids.label}>Shown as</FieldLabel>
          <Input
            id={ids.label}
            value={method.label}
            maxLength={200}
            onChange={(event) => set({ label: event.target.value })}
          />
        </Field>
        <Button type="button" size="icon" variant="ghost" aria-label="Remove this sign-in" onClick={onRemove}>
          <Trash2 />
        </Button>
      </div>
      {probe === null ? null : (
        <p className="flex flex-wrap items-center gap-1.5 text-xs text-muted-foreground">
          Signs in at <span className="font-mono break-all">{probe.issuer}</span>
          {probe.dynamicRegistration ? (
            <Badge variant="secondary">registers agx hub itself</Badge>
          ) : (
            <Badge variant="outline">needs a client ID</Badge>
          )}
        </p>
      )}
      <OAuthFields
        values={method}
        onChange={(values) => set(values)}
        secret={
          <Field className="gap-1.5">
            <FieldLabel htmlFor={ids.secret}>Client secret</FieldLabel>
            <Input
              id={ids.secret}
              type="password"
              autoComplete="off"
              className="font-mono"
              placeholder={method.saved ? "empty: keep the stored one" : "only for a confidential client"}
              value={method.clientSecret}
              onChange={(event) => set({ clientSecret: event.target.value, clearClientSecret: false })}
            />
          </Field>
        }
      />
      {method.saved ? (
        <p className="text-xs text-muted-foreground">
          Key <span className="font-mono">{method.key}</span>: connections made with it keep working when you change the
          rest.
          {method.clientSecret === "" ? (
            <Button
              type="button"
              variant="link"
              size="sm"
              className="h-auto px-1 text-xs"
              onClick={() => set({ clearClientSecret: !method.clearClientSecret })}
            >
              {method.clearClientSecret ? "Keep the stored client secret" : "Remove the stored client secret"}
            </Button>
          ) : null}
        </p>
      ) : null}
    </div>
  );
}

const credentialKindLabel = (credential: Credential.Credential): string =>
  Match.value(credential.kind).pipe(
    Match.when("oauth", () => (credential.oauth?.connected === true ? "OAuth, signed in" : "OAuth, not signed in")),
    Match.when("bearer", () => "Token"),
    Match.when("headers", () => "Headers"),
    Match.when("none", () => "No secret"),
    Match.exhaustive,
  );

/** The editor of a server's auth methods; `error` is the field's error, shown under it. */
export function AuthMethodsEditor({
  values,
  onChange,
  manages,
  probe = null,
  error,
}: {
  readonly values: AuthValues;
  readonly onChange: (values: AuthValues) => void;
  /** Owners and admins pick shared credentials; members see them only. */
  readonly manages: boolean;
  readonly probe?: ServerProbe.ProbeResult | null;
  readonly error?: string | undefined;
}) {
  const credentials = useQuery(Api.credentials);
  const teams = useQuery(Api.teams);
  const shared = (credentials.data ?? []).filter((credential) => !Credential.Owner.guards.User(credential.owner));
  const set = (patch: Partial<AuthValues>) => onChange({ ...values, ...patch });
  const ownerOf = (credential: Credential.Credential) =>
    Credential.Owner.match(credential.owner, {
      Org: () => "Everyone in the organization",
      Team: ({ teamId }) => `Team ${teams.data?.find((team) => team.id === teamId)?.name ?? teamId}`,
      User: () => "You",
    });

  return (
    <div className="grid gap-4">
      <Section
        icon={<LogIn />}
        title="Each person signs in with their own account"
        description="Recommended when the server knows its users: everyone acts as themselves, and agx hub keeps and refreshes their tokens."
      >
        {values.oauth.length === 0 ? (
          <p className="text-sm text-muted-foreground">
            {probe?.oauth === null || probe?.oauth === undefined
              ? "No OAuth sign-in. Add one if the server supports OAuth."
              : "The server supports OAuth; add a sign-in to use it."}
          </p>
        ) : null}
        {values.oauth.map((method, index) => (
          <OAuthMethodCard
            key={method.key}
            method={method}
            probe={probe?.oauth ?? null}
            onChange={(next) => set({ oauth: values.oauth.map((current, i) => (i === index ? next : current)) })}
            onRemove={() => set({ oauth: values.oauth.filter((_, i) => i !== index) })}
          />
        ))}
        <Button
          type="button"
          size="sm"
          variant="outline"
          className="w-fit"
          onClick={() =>
            set({
              oauth: [
                ...values.oauth,
                newOAuthMethod(
                  values.oauth.map((method) => method.key),
                  probe?.oauth?.issuer ?? null,
                ),
              ],
            })
          }
        >
          <Plus />
          Add an OAuth sign-in
        </Button>
      </Section>

      <Section
        icon={<KeyRound />}
        title="Each person enters a secret of their own"
        description="For servers that take API keys or personal access tokens instead of a sign-in."
      >
        <SwitchRow
          checked={values.bearer}
          onChange={(bearer) => set({ bearer })}
          label="A personal token"
          description="Sent as Authorization: Bearer …"
        />
        <SwitchRow
          checked={values.headers}
          onChange={(headers) => set({ headers })}
          label="Personal headers"
          description="Header names and values each person enters, such as X-Api-Key."
        />
      </Section>

      <Section
        icon={<UsersRound />}
        title="Shared credentials"
        description={
          <>
            A service account of the organization or a team, used for everyone it belongs to who has not connected their
            own. Manage them on{" "}
            <Link to="/connections" className="text-foreground underline underline-offset-4">
              Connections
            </Link>
            .
          </>
        }
      >
        {values.shared.length === 0 ? <p className="text-sm text-muted-foreground">None.</p> : null}
        {values.shared.map((credentialId) => {
          const credential = shared.find((candidate) => candidate.id === credentialId);
          return (
            <div key={credentialId} className="flex items-center gap-3 rounded-lg border px-3 py-2">
              <div className="min-w-0 flex-1">
                <div className="truncate text-sm font-medium">{credential?.name ?? credentialId}</div>
                <div className="truncate text-xs text-muted-foreground">
                  {credential === undefined
                    ? "Not visible to you"
                    : `${ownerOf(credential)} · ${credentialKindLabel(credential)}`}
                </div>
              </div>
              {manages ? (
                <Button
                  type="button"
                  size="icon-sm"
                  variant="ghost"
                  aria-label={`Stop using ${credential?.name ?? credentialId}`}
                  onClick={() => set({ shared: values.shared.filter((id) => id !== credentialId) })}
                >
                  <X />
                </Button>
              ) : null}
            </div>
          );
        })}
        {manages ? (
          <ComboboxControl
            aria-label="Add a shared credential"
            value=""
            placeholder={shared.length === 0 ? "No shared credentials yet" : "Add a shared credential…"}
            disabled={shared.length === 0}
            onValueChange={(credentialId) => {
              if (credentialId !== "" && !values.shared.includes(credentialId)) {
                set({ shared: [...values.shared, credentialId] });
              }
            }}
            options={shared.flatMap((credential) =>
              values.shared.includes(credential.id)
                ? []
                : [
                    {
                      value: credential.id,
                      label: credential.name,
                      detail: `${ownerOf(credential)} · ${credentialKindLabel(credential)}`,
                    },
                  ],
            )}
          />
        ) : null}
      </Section>

      <Section
        icon={<Globe />}
        title="Without signing in"
        description="For public servers, or to offer what a server allows anonymously to people who have not connected."
      >
        <SwitchRow
          checked={values.none}
          onChange={(none) => set({ none })}
          label="Anyone may use it without a credential"
          description={
            probe?.requiresAuth === true
              ? "The server refused agx hub without a credential when it was checked."
              : "agx hub reaches it with no credential when nothing else applies."
          }
        />
      </Section>
      {error === undefined ? null : <p className="text-xs text-destructive">{error}</p>}
    </div>
  );
}
