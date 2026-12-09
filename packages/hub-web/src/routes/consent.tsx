import { useMutation, useQuery } from "@tanstack/react-query";
import { createFileRoute } from "@tanstack/react-router";
import * as Api from "#/api/Api.ts";
import * as Consent from "#/api/Consent.ts";
import { runtime } from "#/api/runtime.ts";
import { pageTitle } from "#/components/page.tsx";
import { ErrorAlert } from "#/components/errors.tsx";
import { formSchema, useAppForm, submitHandler } from "#/components/form.tsx";
import {
  emptySelection,
  ClientField,
  clientMessage,
  ClientSelection,
  namesClient,
  toChoice,
} from "#/components/client-picker.tsx";
import { Button } from "#/components/ui/button.tsx";
import { Card, CardContent, CardDescription, CardFooter, CardHeader, CardTitle } from "#/components/ui/card.tsx";

export const Route = createFileRoute("/consent")({
  head: () => ({ meta: [{ title: pageTitle("Connect a harness") }] }),
  component: ConsentPage,
});

const scopeLabels = new Map([
  ["openid", "Know who you are"],
  ["profile", "Read your name and picture"],
  ["email", "Read your email address"],
  ["offline_access", "Stay connected until you revoke it"],
]);

const ConsentForm = formSchema({ client: ClientSelection }, (value) => [
  [["client"], namesClient(value.client), clientMessage],
]);

const consentDefaults: typeof ConsentForm.Type = { client: emptySelection };

/**
 * The authorization server's consent page: a harness asks for access to `/mcp`, and the user picks the client it
 * runs on, whose settings it then gets. The whole query string is the server's signed authorization request, passed
 * back as is.
 */
function ConsentPage() {
  const oauthQuery = window.location.search.replace(/^\?/, "");
  const params = new URLSearchParams(oauthQuery);
  const oauthClientId = params.get("client_id") ?? "";
  const scopes = (params.get("scope") ?? "").split(" ").filter((scope) => scope.length > 0);

  const harness = useQuery({
    ...Api.oauthClient(oauthClientId),
    enabled: oauthClientId.length > 0,
  });

  const decide = useMutation({
    meta: { error: { title: "Could not record your decision" } },
    mutationFn: (
      decision: { readonly accept: true; readonly selection: ClientSelection } | { readonly accept: false },
    ) => {
      const client = decision.accept ? toChoice(decision.selection) : undefined;
      return runtime.runPromise(
        Consent.decide(
          decision.accept && client !== undefined
            ? { oauthQuery, accept: true, client }
            : { oauthQuery, accept: false },
        ),
      );
    },
    onSuccess: ({ redirectUrl }) => window.location.assign(redirectUrl),
  });
  const form = useAppForm({
    defaultValues: consentDefaults,
    validators: { onChange: ConsentForm },
    onSubmit: ({ value }) =>
      decide.mutateAsync({ accept: true, selection: value.client }).then(
        () => undefined,
        () => undefined,
      ),
  });

  const name = harness.data?.name ?? "A harness";

  return (
    <form noValidate onSubmit={submitHandler(form)}>
      <Card>
        <CardHeader>
          <CardTitle>Connect {name}</CardTitle>
          <CardDescription>
            {name} wants to use your agx hub MCP endpoint. It signs in as a credential of the client you pick, and gets
            what that client is set up for (its context tags, how it loads tools, whether it may manage agx hub). Revoke
            it on the Clients page.
          </CardDescription>
        </CardHeader>
        <CardContent className="grid gap-5">
          {scopes.length === 0 ? null : (
            <ul className="list-disc pl-5 text-sm text-muted-foreground">
              {scopes.map((scope) => (
                <li key={scope}>{scopeLabels.get(scope) ?? scope}</li>
              ))}
            </ul>
          )}
          <form.AppField name="client">{() => <ClientField />}</form.AppField>
          <ErrorAlert error={harness.error} title="Could not load the harness" />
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
