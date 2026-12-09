import { useMutation, useQuery } from "@tanstack/react-query";
import { createFileRoute } from "@tanstack/react-router";
import * as Schema from "effect/Schema";
import { CircleAlert, KeyRound, LogIn } from "lucide-react";
import * as Api from "#/api/Api.ts";
import * as Auth from "#/api/Auth.ts";
import { runtime } from "#/api/runtime.ts";
import { pageTitle } from "#/components/page.tsx";
import { PasswordSignIn } from "#/components/password.tsx";
import { LoadAlert } from "#/components/errors.tsx";
import { Alert, AlertDescription, AlertTitle } from "#/components/ui/alert.tsx";
import { Button } from "#/components/ui/button.tsx";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "#/components/ui/card.tsx";
import { Separator } from "#/components/ui/separator.tsx";

const SignInSearch = Schema.Struct({
  /** Where to go once signed in; only an app path is followed. */
  redirect: Schema.optional(Schema.String),
  /** Set by Better Auth when a sign-in failed, e.g. `invitation_required`. */
  error: Schema.optional(Schema.String),
});

/** Only paths of this app, never another origin. */
const appPath = (value: string | undefined): string | undefined =>
  value !== undefined && value.startsWith("/") && !value.startsWith("//") ? value : undefined;

export const Route = createFileRoute("/sign-in")({
  head: () => ({ meta: [{ title: pageTitle("Sign in") }] }),
  // The authorization server sends harness users here with its signed query; those parameters stay in the URL, where
  // the auth client reads them to resume the authorization once the user is signed in.
  validateSearch: Schema.toStandardSchemaV1(SignInSearch),
  component: SignIn,
});

const invitationRequired = "This address has no invitation. Ask an organization admin to invite you.";
const errorMessages = new Map([
  ["invitation_required", invitationRequired],
  ["signup_disabled", invitationRequired],
]);

function SignIn() {
  const search = Route.useSearch();
  const options = useQuery(Api.signInOptions);
  const callbackURL = appPath(search.redirect) ?? "/";

  // During an authorization (a signed query in the URL) the server answers a sign-in with the redirect back into it,
  // which the client follows; otherwise, go on here.
  const signedIn = () => {
    if (!new URLSearchParams(window.location.search).has("sig")) {
      window.location.assign(callbackURL);
    }
  };
  const provider = useMutation({
    meta: { error: { title: "Could not sign you in" } },
    mutationFn: (providerId: string) => runtime.runPromise(Auth.signInWithProvider(providerId, callbackURL)),
  });
  const passkey = useMutation({
    meta: { error: { title: "Could not sign you in" } },
    mutationFn: () => runtime.runPromise(Auth.signInWithPasskey()),
    onSuccess: signedIn,
  });
  const providers = options.data?.providers ?? [];
  const password = options.data?.password === true;

  const failure =
    search.error === undefined ? undefined : (errorMessages.get(search.error) ?? search.error.replaceAll("_", " "));

  return (
    <Card>
      <CardHeader>
        <CardTitle>Sign in</CardTitle>
        <CardDescription>
          agx hub is invitation-only.{" "}
          {providers.length > 0
            ? "Sign in with your identity provider, a passkey or your password."
            : "Sign in with a passkey or your password."}
        </CardDescription>
      </CardHeader>
      <CardContent className="grid gap-3">
        {failure === undefined ? null : (
          <Alert variant="destructive">
            <CircleAlert />
            <AlertTitle>Signing in failed</AlertTitle>
            <AlertDescription>{failure}</AlertDescription>
          </Alert>
        )}
        {providers.map((entry) => (
          <Button
            key={entry.id}
            variant="outline"
            size="lg"
            disabled={provider.isPending}
            onClick={() => provider.mutate(entry.id)}
          >
            <LogIn />
            Continue with {entry.name}
          </Button>
        ))}
        {providers.length > 0 ? <Or /> : null}
        <Button
          size="lg"
          variant={password ? "outline" : "default"}
          disabled={passkey.isPending}
          onClick={() => passkey.mutate()}
        >
          <KeyRound />
          Sign in with a passkey
        </Button>
        {password ? (
          <>
            <Or />
            <PasswordSignIn onSignedIn={signedIn} />
          </>
        ) : null}
        <LoadAlert query={options} what="the sign-in options" />
      </CardContent>
    </Card>
  );
}

function Or() {
  return (
    <div className="flex items-center gap-3 text-xs text-muted-foreground">
      <Separator className="flex-1" />
      or
      <Separator className="flex-1" />
    </div>
  );
}
