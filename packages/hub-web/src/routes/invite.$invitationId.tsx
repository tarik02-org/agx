import * as Organization from "@agx-hub/domain/Organization";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { createFileRoute, Link, useNavigate } from "@tanstack/react-router";
import * as Schema from "effect/Schema";
import * as Api from "#/api/Api.ts";
import * as Members from "#/api/Members.ts";
import { runtime } from "#/api/runtime.ts";
import { CircleAlert } from "lucide-react";
import { LoadAlert } from "#/components/errors.tsx";
import { Alert, AlertDescription, AlertTitle } from "#/components/ui/alert.tsx";
import { formatDate, pageTitle } from "#/components/page.tsx";
import { PasswordSignUp } from "#/components/password.tsx";
import { Separator } from "#/components/ui/separator.tsx";
import { Button, buttonVariants } from "#/components/ui/button.tsx";
import { Card, CardContent, CardDescription, CardFooter, CardHeader, CardTitle } from "#/components/ui/card.tsx";
import { decodeParams } from "#/lib/route-params.ts";

export const Route = createFileRoute("/invite/$invitationId")({
  params: { parse: decodeParams(Schema.Struct({ invitationId: Organization.InvitationId })) },
  head: () => ({ meta: [{ title: pageTitle("Invitation") }] }),
  component: Invite,
});

function Invite() {
  const { invitationId: id } = Route.useParams();
  const navigate = useNavigate();
  const invitation = useQuery(Api.invitation(id));
  const me = useQuery(Api.me);
  const options = useQuery(Api.signInOptions);
  const queryClient = useQueryClient();

  const accept = useMutation({
    meta: { error: { title: "Could not accept the invitation" } },
    mutationFn: () => runtime.runPromise(Members.acceptInvitation(id)),
    onSuccess: () => navigate({ to: "/" }),
  });

  if (invitation.isPending) {
    return <p className="text-center text-muted-foreground">Loading…</p>;
  }
  if (invitation.isError) {
    return (
      <Card>
        <CardHeader>
          <CardTitle>Invitation</CardTitle>
          <CardDescription>The link may be mistyped, or the invitation was canceled.</CardDescription>
        </CardHeader>
        <CardContent>
          <LoadAlert query={invitation} what="the invitation" />
        </CardContent>
      </Card>
    );
  }
  const details = invitation.data;
  const pending = details.status === "pending";
  const signedInAs = me.data?.user.email;

  return (
    <Card>
      <CardHeader>
        <CardTitle>Join {details.organizationName}</CardTitle>
        <CardDescription>
          {details.inviterName} invited {details.email} as {details.role}.
          {pending
            ? ` The invitation expires ${formatDate(details.expiresAt)}.`
            : ` The invitation is ${details.status}.`}
        </CardDescription>
      </CardHeader>
      <CardContent className="grid gap-2 text-sm">
        {signedInAs === undefined ? (
          <>
            <p className="text-muted-foreground">
              Sign in as {details.email} with your identity provider or a passkey to accept. Your account is created on
              first sign-in.
            </p>
            {pending && options.data?.password === true ? (
              <>
                <div className="my-2 flex items-center gap-3 text-xs text-muted-foreground">
                  <Separator className="flex-1" />
                  or create your account with a password
                  <Separator className="flex-1" />
                </div>
                <PasswordSignUp
                  email={details.email}
                  proof={{ invitationId: id }}
                  submitLabel="Create account and accept"
                  // Signed in now: the page shows who as, and the acceptance's failure, if it fails.
                  onCreated={() =>
                    queryClient.invalidateQueries({ queryKey: Api.me.queryKey }).then(() => accept.mutate())
                  }
                />
              </>
            ) : null}
          </>
        ) : signedInAs.toLowerCase() === details.email.toLowerCase() ? (
          <p className="text-muted-foreground">You are signed in as {signedInAs}.</p>
        ) : (
          <Alert variant="destructive">
            <CircleAlert />
            <AlertTitle>Signed in as someone else</AlertTitle>
            <AlertDescription>
              You are signed in as {signedInAs}; this invitation is for {details.email}. Sign out and sign in again.
            </AlertDescription>
          </Alert>
        )}
      </CardContent>
      <CardFooter className="justify-end">
        {signedInAs === undefined ? (
          <Link to="/sign-in" search={{ redirect: `/invite/${id}` }} className={buttonVariants()}>
            Sign in to accept
          </Link>
        ) : (
          <Button disabled={!pending || accept.isPending} onClick={() => accept.mutate()}>
            Accept invitation
          </Button>
        )}
      </CardFooter>
    </Card>
  );
}
