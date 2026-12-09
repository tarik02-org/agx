import * as Resource from "@agx-hub/domain/Resource";
import * as SecretRequest from "@agx-hub/domain/SecretRequest";
import { useQuery } from "@tanstack/react-query";
import { createFileRoute, Link } from "@tanstack/react-router";
import * as Match from "effect/Match";
import * as Schema from "effect/Schema";
import { CircleCheck, Clock, ShieldCheck } from "lucide-react";
import * as Api from "#/api/Api.ts";
import * as Connections from "#/api/Connections.ts";
import { runtime } from "#/api/runtime.ts";
import { ErrorAlert, LoadAlert } from "#/components/errors.tsx";
import { formatDate, Loading, PageHeader, pageTitle } from "#/components/page.tsx";
import { SecretForm } from "#/components/server-connect.tsx";
import { Alert, AlertDescription, AlertTitle } from "#/components/ui/alert.tsx";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "#/components/ui/card.tsx";

export const Route = createFileRoute("/secrets/$requestId")({
  head: () => ({ meta: [{ title: pageTitle("Enter a secret") }] }),
  component: SecretPage,
});

const isRequestId = Schema.is(SecretRequest.SecretRequestId);

/**
 * Where a user pastes a token or headers that their agent asked agx hub for: the agent handed them this one-time link
 * instead of taking the secret itself, so the secret goes from here to agx hub and never through the chat.
 */
function SecretPage() {
  const { requestId } = Route.useParams();
  const valid = isRequestId(requestId);
  const request = useQuery({
    ...Api.secretRequest(SecretRequest.SecretRequestId.make(requestId)),
    enabled: valid,
  });

  const found = request.data;

  return (
    <>
      <PageHeader
        title="Enter a secret for your agent"
        description="Your agent asked agx hub to connect you to an MCP server. Paste the secret here, not in the chat: agx hub keeps it encrypted and your agent never sees it."
      />
      {!valid || (request.error !== null && found === undefined) ? (
        <ErrorAlert error={valid ? request.error : new Error("This link is malformed")} title="This link does not work">
          <p className="mt-1">
            It was made for another agx hub user, or it does not exist. Sign in as the user your agent acts for, or ask
            your agent for a new link.
          </p>
        </ErrorAlert>
      ) : null}
      {valid && request.isPending ? <Loading label="Loading the request…" /> : null}
      {found === undefined ? null : (
        <Card className="max-w-xl">
          <CardHeader>
            <CardTitle className="flex items-center gap-2">
              <ShieldCheck className="size-5 text-muted-foreground" />
              {found.serverName}
            </CardTitle>
            <CardDescription>
              <span className="font-mono text-xs break-all">{found.serverUrl}</span>
            </CardDescription>
          </CardHeader>
          <CardContent className="grid gap-4">
            <RequestBody request={found} />
          </CardContent>
        </Card>
      )}
      {valid && found !== undefined ? <LoadAlert query={request} what="the request" className="mt-4" /> : null}
    </>
  );
}

/** The form while the link is open; what happened once it is used or expired. */
function RequestBody({ request }: { readonly request: SecretRequest.SecretRequest }) {
  return Match.value(request.status).pipe(
    Match.when("open", () => (
      <>
        <p className="flex items-center gap-1.5 text-sm text-muted-foreground">
          <Clock className="size-4" />
          Works once, until {formatDate(request.expiresAt)}.
          {request.connection === Resource.defaultConnection ? null : (
            <span>
              {" "}
              For your connection <span className="font-mono">{request.connection}</span>.
            </span>
          )}
        </p>
        <SecretForm
          resourceId={request.resourceId}
          connection={request.connection}
          kind={request.kind}
          invalidates={[Api.keys.secretRequest(request.id)]}
          submit={(payload) => runtime.runPromise(Connections.submitSecret(request.id, payload))}
        />
      </>
    )),
    Match.when("used", () => (
      <Alert>
        <CircleCheck />
        <AlertTitle>Connected</AlertTitle>
        <AlertDescription>
          agx hub has your {request.kind === "bearer" ? "token" : "headers"} for {request.serverName}. Go back to your
          agent: the server&apos;s tools are there now. Manage the connection on{" "}
          <Link to="/connections" className="underline">
            Connections
          </Link>
          .
        </AlertDescription>
      </Alert>
    )),
    Match.when("expired", () => (
      <Alert variant="destructive">
        <Clock />
        <AlertTitle>This link expired</AlertTitle>
        <AlertDescription>Ask your agent for a new one.</AlertDescription>
      </Alert>
    )),
    Match.exhaustive,
  );
}
