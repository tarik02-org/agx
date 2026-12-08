import { useMutation, useQuery } from "@tanstack/react-query";
import { createFileRoute } from "@tanstack/react-router";
import * as Schema from "effect/Schema";
import * as Api from "#/api/Api.ts";
import { pageTitle } from "#/components/page.tsx";
import { ErrorAlert } from "#/components/errors.tsx";
import { formSchema, useAppForm, submitHandler } from "#/components/form.tsx";
import {
  emptySelection,
  MachineField,
  machineMessage,
  MachineSelection,
  namesMachine,
  toChoice,
} from "#/components/machine-picker.tsx";
import { Button } from "#/components/ui/button.tsx";
import { Card, CardContent, CardDescription, CardFooter, CardHeader, CardTitle } from "#/components/ui/card.tsx";

export const Route = createFileRoute("/consent")({
  head: () => ({ meta: [{ title: pageTitle("Connect a harness") }] }),
  component: Consent,
});

const scopeLabels = new Map([
  ["openid", "Know who you are"],
  ["profile", "Read your name and picture"],
  ["email", "Read your email address"],
  ["offline_access", "Stay connected until you revoke it"],
]);

/** The scope of the management tools (`Auth.manageScope` on the server), which the user may leave out. */
const manageScope = "agx-hub:manage";

const ConsentForm = formSchema({ machine: MachineSelection, manage: Schema.Boolean }, (value) => [
  [["machine"], namesMachine(value.machine), machineMessage],
]);

const consentDefaults: typeof ConsentForm.Type = { machine: emptySelection, manage: true };

/**
 * The authorization server's consent page: a harness asks for access to `/mcp`, and the user picks the machine it
 * runs on. The whole query string is the server's signed authorization request, passed back as is.
 */
function Consent() {
  const oauthQuery = window.location.search.replace(/^\?/, "");
  const params = new URLSearchParams(oauthQuery);
  const clientId = params.get("client_id") ?? "";
  const scopes = (params.get("scope") ?? "").split(" ").filter((scope) => scope.length > 0);
  const asksManage = scopes.includes(manageScope);

  const client = useQuery({
    ...Api.oauthClient(clientId),
    enabled: clientId.length > 0,
  });

  const decide = useMutation({
    meta: { error: { title: "Could not record your decision" } },
    mutationFn: (
      decision:
        | { readonly accept: true; readonly selection: MachineSelection; readonly manage: boolean }
        | { readonly accept: false },
    ) => {
      const machine = decision.accept ? toChoice(decision.selection) : undefined;
      return Api.run((api) =>
        api.oauth.consent({
          payload:
            decision.accept && machine !== undefined
              ? {
                  oauthQuery,
                  accept: true,
                  machine,
                  scopes: scopes.filter((scope) => decision.manage || scope !== manageScope),
                }
              : { oauthQuery, accept: false },
        }),
      );
    },
    onSuccess: ({ redirectUrl }) => window.location.assign(redirectUrl),
  });
  const form = useAppForm({
    defaultValues: consentDefaults,
    validators: { onChange: ConsentForm },
    onSubmit: ({ value }) =>
      decide.mutateAsync({ accept: true, selection: value.machine, manage: asksManage && value.manage }).then(
        () => undefined,
        () => undefined,
      ),
  });

  const name = client.data?.name ?? "A harness";

  return (
    <form noValidate onSubmit={submitHandler(form)}>
      <Card>
        <CardHeader>
          <CardTitle>Connect {name}</CardTitle>
          <CardDescription>
            {name} wants to use your agx hub MCP endpoint. Its access is bound to the machine you pick, and you can
            revoke it by deleting the machine.
          </CardDescription>
        </CardHeader>
        <CardContent className="grid gap-5">
          {scopes.length === 0 ? null : (
            <ul className="list-disc pl-5 text-sm text-muted-foreground">
              {scopes
                .filter((scope) => scope !== manageScope)
                .map((scope) => (
                  <li key={scope}>{scopeLabels.get(scope) ?? scope}</li>
                ))}
            </ul>
          )}
          <form.AppField name="machine">{() => <MachineField />}</form.AppField>
          {asksManage ? (
            <form.AppField name="manage">
              {(field) => (
                <field.SwitchField
                  label="Let it manage agx hub"
                  description="Adds tools to connect MCP servers, import and edit skills, tag and turn things on or off, as you and with your permissions. Deleting asks you first. Off: it only uses what agx hub serves it."
                />
              )}
            </form.AppField>
          ) : null}
          <ErrorAlert error={client.error} title="Could not load the harness" />
        </CardContent>
        <CardFooter className="justify-end gap-2">
          <Button
            type="button"
            variant="ghost"
            disabled={decide.isPending}
            onClick={() => decide.mutate({ accept: false })}
          >
            Deny
          </Button>
          <form.AppForm>
            <form.SubmitButton disabled={decide.isPending}>Allow</form.SubmitButton>
          </form.AppForm>
        </CardFooter>
      </Card>
    </form>
  );
}
