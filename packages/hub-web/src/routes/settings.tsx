import * as Organization from "@agx-hub/domain/Organization";
import type * as Session from "@agx-hub/domain/Session";
import { useMutation, useQuery } from "@tanstack/react-query";
import { createFileRoute, Link } from "@tanstack/react-router";
import * as Schema from "effect/Schema";
import { Check, Minus } from "lucide-react";
import * as Api from "#/api/Api.ts";
import * as OrganizationSettings from "#/api/OrganizationSettings.ts";
import { runtime } from "#/api/runtime.ts";
import { useManages, useTeamMode } from "#/components/config.tsx";
import { LoadAlert } from "#/components/errors.tsx";
import { formSchema, submitHandler, useAppForm } from "#/components/form.tsx";
import { ListSkeleton } from "#/components/list.tsx";
import { PageHeader, pageTitle } from "#/components/page.tsx";
import { buttonVariants } from "#/components/ui/button.tsx";
import { Card, CardAction, CardContent, CardDescription, CardHeader, CardTitle } from "#/components/ui/card.tsx";
import { Switch } from "#/components/ui/switch.tsx";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "#/components/ui/table.tsx";
import { teamUiSetting, useStored } from "#/lib/local-storage.ts";
import { cn } from "cn";

export const Route = createFileRoute("/settings")({
  head: () => ({ meta: [{ title: pageTitle("Settings") }] }),
  component: Settings,
});

const isOrganizationName = Schema.is(Organization.OrganizationName);

const NameValues = formSchema({ name: Schema.String }, (value) => [
  [["name"], isOrganizationName(value.name.trim()), "Name the organization, in up to 100 characters"],
]);

/** What each role may do, as the server checks it; a role has every right of the roles below it. */
const rights: ReadonlyArray<{ readonly what: string; readonly roles: ReadonlyArray<Session.Role> }> = [
  {
    what: "Add MCP servers, skills, instructions and prompts of their own, and choose what is on for them",
    roles: ["owner", "admin", "member"],
  },
  { what: "Approve the tool calls of their own agents", roles: ["owner", "admin", "member"] },
  {
    what: "Change the organization's resources, bundles, skill sources and shared credentials",
    roles: ["owner", "admin"],
  },
  { what: "Assign things to everyone, a team or a person, and manage teams", roles: ["owner", "admin"] },
  { what: "Invite members and admins, change their roles and remove them", roles: ["owner", "admin"] },
  { what: "Rename the organization", roles: ["owner", "admin"] },
  { what: "Invite owners, and change or remove an owner", roles: ["owner"] },
];

const roleColumns: ReadonlyArray<Session.Role> = ["owner", "admin", "member"];

/** The organization this hub serves: its name, who may do what, and how the deployment is set up. */
function Settings() {
  const settings = useQuery(Api.settings);
  const members = useQuery(Api.members);
  const manages = useManages();
  const teamMode = useTeamMode();
  const [teamUi, setTeamUi] = useStored(teamUiSetting, "auto");
  const owners = (members.data ?? []).filter((member) => member.role === "owner");

  return (
    <>
      <PageHeader
        title="Settings"
        description="The organization this hub serves: its name, who may do what, and how the deployment is set up."
      />
      <div className="grid max-w-3xl gap-6">
        <LoadAlert query={settings} what="the settings" />
        {settings.isPending ? <ListSkeleton rows={2} /> : null}
        <Card>
          <CardHeader>
            <CardTitle>Workspace mode</CardTitle>
            <CardDescription>
              {teamMode
                ? "Team & organization controls (Members, Teams, shared credentials, Who gets what) are shown in the sidebar."
                : "Solo mode hides multi-user controls until you invite a teammate or create a team."}
            </CardDescription>
            <CardAction>
              <Link to="/members" search={{}} className={cn(buttonVariants({ variant: "outline", size: "sm" }))}>
                Invite teammate
              </Link>
            </CardAction>
          </CardHeader>
          <CardContent>
            <label className="flex items-center justify-between gap-4 text-sm">
              <span>
                <span className="font-medium">Always show team & organization controls</span>
                <span className="block text-xs text-muted-foreground">
                  Show Members, Teams, Bundles, and shared credentials even in a single-user workspace.
                </span>
              </span>
              <Switch
                checked={teamUi === "always"}
                onCheckedChange={(checked) => setTeamUi(checked ? "always" : "auto")}
              />
            </label>
          </CardContent>
        </Card>

        {settings.data === undefined ? null : (
          <Card>
            <CardHeader>
              <CardTitle>Organization</CardTitle>
              <CardDescription>
                One organization per hub; everyone here belongs to it. Its ID stays{" "}
                <code className="font-mono">{settings.data.slug}</code> when it is renamed.
              </CardDescription>
            </CardHeader>
            <CardContent>
              {manages ? (
                <NameForm key={settings.data.name} name={settings.data.name} />
              ) : (
                <p className="text-sm font-medium">{settings.data.name}</p>
              )}
            </CardContent>
          </Card>
        )}

        <Card className="pb-0">
          <CardHeader>
            <CardTitle>Roles</CardTitle>
            <CardDescription>
              Admins cannot change, remove or invite owners, and the organization always keeps at least one owner.
              Approvals are self-service: each person approves their own agents&apos; calls.
            </CardDescription>
          </CardHeader>
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead className="pl-6">Who may</TableHead>
                {roleColumns.map((role) => (
                  <TableHead key={role} className="w-20 text-center capitalize last:pr-6">
                    {role}
                  </TableHead>
                ))}
              </TableRow>
            </TableHeader>
            <TableBody>
              {rights.map((right) => (
                <TableRow key={right.what}>
                  <TableCell className="pl-6 whitespace-normal">{right.what}</TableCell>
                  {roleColumns.map((role) => (
                    <TableCell key={role} className="text-center last:pr-6">
                      {right.roles.includes(role) ? (
                        <Check className="mx-auto size-4" aria-label="Yes" />
                      ) : (
                        <Minus className="mx-auto size-4 text-muted-foreground" aria-label="No" />
                      )}
                    </TableCell>
                  ))}
                </TableRow>
              ))}
            </TableBody>
          </Table>
        </Card>

        <Card>
          <CardHeader>
            <CardTitle>Owners</CardTitle>
            <CardDescription>Who may change everything here, other owners included.</CardDescription>
            <CardAction>
              <Link to="/members" search={{}} className={cn(buttonVariants({ variant: "outline", size: "sm" }))}>
                Members
              </Link>
            </CardAction>
          </CardHeader>
          <CardContent className="grid gap-2">
            <LoadAlert query={members} what="the members" />
            {owners.map((owner) => (
              <div key={owner.id} className="text-sm">
                <span className="font-medium">{owner.user.name}</span>{" "}
                <span className="text-muted-foreground">{owner.user.email}</span>
              </div>
            ))}
          </CardContent>
        </Card>

        <Card>
          <CardHeader>
            <CardTitle>Workspace mode</CardTitle>
            <CardDescription>
              {teamMode
                ? "Team & organization controls (Members, Teams, shared credentials, Who gets what) are shown in the sidebar."
                : "Solo mode hides multi-user controls until you invite a teammate or create a team."}
            </CardDescription>
            <CardAction>
              <Link to="/members" search={{}} className={cn(buttonVariants({ variant: "outline", size: "sm" }))}>
                Invite teammate
              </Link>
            </CardAction>
          </CardHeader>
          <CardContent>
            <label className="flex items-center justify-between gap-4 text-sm">
              <span>
                <span className="font-medium">Always show team & organization controls</span>
                <span className="block text-xs text-muted-foreground">
                  Show Members, Teams, Bundles, and shared credentials even in a single-user workspace.
                </span>
              </span>
              <Switch
                checked={teamUi === "always"}
                onCheckedChange={(checked) => setTeamUi(checked ? "always" : "auto")}
              />
            </label>
          </CardContent>
        </Card>

        {settings.data === undefined ? null : (
          <Card>
            <CardHeader>
              <CardTitle>Deployment</CardTitle>
              <CardDescription>
                Set by the server&apos;s environment; change them where agx hub is deployed.
              </CardDescription>
            </CardHeader>
            <CardContent>
              <dl className="grid gap-3 text-sm sm:grid-cols-[max-content_1fr] sm:gap-x-6">
                <dt className="text-muted-foreground">Sign-in</dt>
                <dd>{signInMethods(settings.data.signIn).join(", ")}</dd>
                <dt className="text-muted-foreground">Public URL</dt>
                <dd className="font-mono break-all">{settings.data.publicUrl}</dd>
                <dt className="text-muted-foreground">Audit log</dt>
                <dd>Keeps tool calls for {formatDays(settings.data.auditRetentionDays)}</dd>
              </dl>
            </CardContent>
          </Card>
        )}
      </div>
    </>
  );
}

/** The organization's name, for owners and admins. */
function NameForm({ name }: { readonly name: string }) {
  const rename = useMutation({
    meta: { error: { title: "Could not rename the organization" }, invalidates: [Api.keys.settings, Api.keys.me] },
    mutationFn: (next: string) => runtime.runPromise(OrganizationSettings.rename(next)),
  });
  const form = useAppForm({
    defaultValues: { name },
    validators: { onChange: NameValues },
    onSubmit: ({ value }) =>
      rename.mutateAsync(value.name.trim()).then(
        () => undefined,
        () => undefined,
      ),
  });
  return (
    <form className="grid gap-3" noValidate onSubmit={submitHandler(form)}>
      <form.AppField name="name">{(field) => <field.TextField label="Name" maxLength={100} />}</form.AppField>
      <div>
        <form.AppForm>
          <form.SubmitButton pendingLabel="Saving…">Save</form.SubmitButton>
        </form.AppForm>
      </div>
    </form>
  );
}

const signInMethods = (options: Session.SignInOptions): ReadonlyArray<string> => [
  ...options.providers.map((provider) => provider.name),
  ...(options.passkey ? ["Passkey"] : []),
  ...(options.password ? ["Email and password"] : []),
];

const formatDays = (days: number): string =>
  days >= 1 && Number.isInteger(days) ? `${days} day${days === 1 ? "" : "s"}` : `${Math.round(days * 24)} hours`;
