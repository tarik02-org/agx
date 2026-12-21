import * as Resource from "@agx-hub/domain/Resource";
import * as Schema from "effect/Schema";
import { useId } from "react";
import type { ReactNode } from "react";
import { SelectControl } from "#/components/choice.tsx";
import { FieldTip } from "#/components/form.tsx";
import { Field, FieldLabel } from "#/components/ui/field.tsx";
import { Input } from "#/components/ui/input.tsx";
import { TagInput } from "#/components/tag-input.tsx";

/** OAuth settings as edited: the port as typed. */
export const OAuthValuesSchema = Schema.Struct({
  clientId: Schema.String,
  scopes: Schema.String,
  redirect: Resource.OAuthRedirect,
  loopbackPort: Schema.String,
});
export type OAuthValues = typeof OAuthValuesSchema.Type;

export const blankOAuth: OAuthValues = { clientId: "", scopes: "", redirect: "hub", loopbackPort: "3000" };

export const oauthValuesOf = (settings: Resource.OAuthSettings | null): OAuthValues =>
  settings === null
    ? blankOAuth
    : {
        clientId: settings.clientId ?? "",
        scopes: settings.scopes,
        redirect: settings.redirect,
        loopbackPort: String(settings.loopbackPort),
      };

/** The loopback port as typed, or the default while it is not one. */
const portOf = (typed: string): number => {
  const port = Number.parseInt(typed, 10);
  return Number.isInteger(port) && port >= 1 && port <= 65_535 ? port : 3000;
};

export const oauthSettingsOf = (values: OAuthValues): Resource.OAuthSettings => ({
  clientId: values.clientId.trim() === "" ? null : values.clientId.trim(),
  scopes: values.scopes.trim(),
  redirect: values.redirect,
  loopbackPort: portOf(values.loopbackPort),
});

/** A scope token (RFC 6749 §3.3): printable ASCII except space, `"` and `\`. */
const scopeToken = /^[\u0021\u0023-\u005B\u005D-\u007E]+$/;

const scopesOf = (scopes: string): ReadonlyArray<string> => scopes.split(/\s+/).filter((scope) => scope !== "");

// Offered even when the server does not advertise them: many providers issue a refresh token only for offline_access.
const commonScopes = ["offline_access", "openid"];

/**
 * The OAuth settings of a shared credential or of a server's personal sign-ins: client ID, scopes, where the provider
 * sends the user back, and the loopback port for that. `secret` is a client secret field shown after the client ID.
 */
export function OAuthFields({
  values,
  onChange,
  secret,
  suggestedScopes = [],
}: {
  readonly values: OAuthValues;
  readonly onChange: (values: OAuthValues) => void;
  readonly secret?: ReactNode;
  /** The scopes the authorization server advertises, when known. */
  readonly suggestedScopes?: ReadonlyArray<string> | undefined;
}) {
  const ids = { clientId: useId(), scopes: useId(), redirect: useId(), port: useId() };
  return (
    <div className="grid gap-3 sm:grid-cols-2">
      <Field className="gap-1.5">
        <FieldLabel htmlFor={ids.clientId}>Client ID</FieldLabel>
        <Input
          id={ids.clientId}
          className="font-mono"
          placeholder="empty: agx hub registers itself"
          value={values.clientId}
          onChange={(event) => onChange({ ...values, clientId: event.target.value })}
        />
      </Field>
      {secret}
      <Field className="gap-1.5">
        <FieldLabel htmlFor={ids.scopes}>Scopes</FieldLabel>
        <TagInput
          id={ids.scopes}
          noun="scope"
          normalize={(typed) => typed.replaceAll(/\s/g, "")}
          isValid={(token) => scopeToken.test(token)}
          rules="A scope has no spaces, quotes or backslashes"
          emptyHint="empty: what the server advertises"
          value={scopesOf(values.scopes)}
          suggestions={[...commonScopes, ...suggestedScopes]}
          onChange={(scopes) => onChange({ ...values, scopes: scopes.join(" ") })}
        />
      </Field>
      <Field className="gap-1.5">
        <FieldLabel htmlFor={ids.redirect}>After signing in</FieldLabel>
        <SelectControl
          id={ids.redirect}
          value={values.redirect}
          onValueChange={(value) => onChange({ ...values, redirect: value === "loopback" ? "loopback" : "hub" })}
          options={[
            { value: "hub", label: "Back to agx hub", detail: "The provider redirects to agx hub's callback" },
            {
              value: "loopback",
              label: "Loopback, then paste the address",
              detail: "For providers that only allow localhost",
            },
          ]}
        />
      </Field>
      {values.redirect === "loopback" ? (
        <Field className="gap-1.5">
          <span className="flex items-center gap-1.5">
            <FieldLabel htmlFor={ids.port}>Loopback port</FieldLabel>
            <FieldTip>Redirects to http://localhost:{portOf(values.loopbackPort)}/callback</FieldTip>
          </span>
          <Input
            id={ids.port}
            inputMode="numeric"
            value={values.loopbackPort}
            onChange={(event) => onChange({ ...values, loopbackPort: event.target.value.replaceAll(/\D/g, "") })}
          />
        </Field>
      ) : null}
    </div>
  );
}
