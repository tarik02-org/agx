import { createFileRoute, useNavigate } from "@tanstack/react-router";
import { useQueryClient } from "@tanstack/react-query";
import * as Schema from "effect/Schema";
import { pageTitle } from "#/components/page.tsx";
import { PasswordSignUp } from "#/components/password.tsx";
import { Alert, AlertDescription, AlertTitle } from "#/components/ui/alert.tsx";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "#/components/ui/card.tsx";
import { CircleAlert } from "lucide-react";

const BootstrapSearch = Schema.Struct({
  /** `AGX_HUB_BOOTSTRAP_TOKEN`; the server checks it. */
  token: Schema.optional(Schema.String),
});

export const Route = createFileRoute("/bootstrap")({
  head: () => ({ meta: [{ title: pageTitle("Set up agx hub") }] }),
  validateSearch: Schema.toStandardSchemaV1(BootstrapSearch),
  component: Bootstrap,
});

/** The first owner's account, with a password, on a hub without users: `/bootstrap?token=<AGX_HUB_BOOTSTRAP_TOKEN>`. */
function Bootstrap() {
  const { token } = Route.useSearch();
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  return (
    <Card>
      <CardHeader>
        <CardTitle>Set up agx hub</CardTitle>
        <CardDescription>
          Create the first owner&apos;s account. It gets a new organization; invite everyone else from the Members page.
          This works once, while agx hub has no users.
        </CardDescription>
      </CardHeader>
      <CardContent>
        {token === undefined || token === "" ? (
          <Alert variant="destructive">
            <CircleAlert />
            <AlertTitle>No bootstrap token</AlertTitle>
            <AlertDescription>
              Open this page as /bootstrap?token=… with the server&apos;s AGX_HUB_BOOTSTRAP_TOKEN.
            </AlertDescription>
          </Alert>
        ) : (
          <PasswordSignUp
            proof={{ bootstrapToken: token }}
            submitLabel="Create owner account"
            onCreated={() => {
              queryClient.clear();
              return navigate({ to: "/", replace: true });
            }}
          />
        )}
      </CardContent>
    </Card>
  );
}
