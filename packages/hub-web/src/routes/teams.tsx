import * as Credential from "@agx-hub/domain/Credential";
import * as Rule from "@agx-hub/domain/Rule";
import * as Team from "@agx-hub/domain/Team";
import type * as Session from "@agx-hub/domain/Session";
import { useMutation, useQuery } from "@tanstack/react-query";
import { createFileRoute, Link } from "@tanstack/react-router";
import * as Schema from "effect/Schema";
import { Pencil, Plus, Trash2, UsersRound, X } from "lucide-react";
import * as Api from "#/api/Api.ts";
import { useManages } from "#/components/config.tsx";
import { ConfirmDialog } from "#/components/confirm.tsx";
import { LoadAlert } from "#/components/errors.tsx";
import { formSchema, useAppForm, submitHandler } from "#/components/form.tsx";
import { EmptyState, ListSkeleton } from "#/components/list.tsx";
import { PageHeader, pageTitle } from "#/components/page.tsx";
import { RouteDialog, useSearchDialogs } from "#/components/route-dialog.tsx";
import { Button } from "#/components/ui/button.tsx";
import { Card, CardAction, CardContent, CardHeader, CardTitle } from "#/components/ui/card.tsx";
import { DialogBody, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "#/components/ui/dialog.tsx";

const TeamsSearch = Schema.Struct({
  /** The new-team dialog is open. */
  new: Schema.optional(Schema.Literal("team")),
  /** The rename dialog of this team is open. */
  rename: Schema.optional(Schema.String),
  /** The delete confirmation of this team is open. */
  delete: Schema.optional(Schema.String),
});

export const Route = createFileRoute("/teams")({
  head: () => ({ meta: [{ title: pageTitle("Teams") }] }),
  validateSearch: Schema.toStandardSchemaV1(TeamsSearch),
  component: Teams,
});

const isTeamName = Schema.is(Team.CreateTeam.fields.name);

const TeamForm = formSchema({ name: Schema.String }, (value) => [
  [["name"], isTeamName(value.name.trim()), "Name the team, in up to 100 characters"],
]);

function Teams() {
  const teams = useQuery(Api.teams);
  const manages = useManages();
  const dialogs = useSearchDialogs(TeamsSearch);
  const search = dialogs.value;
  const close = dialogs.close;
  const openNew = () => dialogs.open({ new: "team" });

  return (
    <>
      <PageHeader
        title="Teams"
        description="Groups of members. A team's assignments (on each resource's and bundle's Who gets it tab) reach every member, with a cascade mode."
      >
        {manages ? (
          <Button onClick={openNew}>
            <Plus />
            New team
          </Button>
        ) : null}
      </PageHeader>
      <LoadAlert query={teams} what="the teams" className="mb-4" />
      {teams.isPending ? <ListSkeleton /> : null}
      {teams.data?.length === 0 ? (
        <EmptyState
          icon={UsersRound}
          title="No teams yet"
          description={
            manages
              ? "Create one, add members, then assign resources and bundles to it."
              : "Owners and admins create teams and add members to them."
          }
        >
          {manages ? (
            <Button variant="outline" onClick={openNew}>
              <Plus />
              New team
            </Button>
          ) : null}
        </EmptyState>
      ) : null}
      <div className="grid gap-4 md:grid-cols-2">
        {(teams.data ?? []).map((team) => (
          <TeamCard
            key={team.id}
            team={team}
            manages={manages}
            onRename={() => dialogs.open({ rename: team.id })}
            onDelete={() => dialogs.open({ delete: team.id })}
          />
        ))}
      </div>
      <RouteDialog value={manages ? search.new : undefined} onClose={close} className="sm:max-w-md">
        {() => <NewTeam onCreated={close} />}
      </RouteDialog>
      <RouteDialog
        value={manages ? teams.data?.find((team) => team.id === search.rename) : undefined}
        onClose={close}
        className="sm:max-w-md"
      >
        {(team) => <RenameTeam team={team} onRenamed={close} />}
      </RouteDialog>
      <ConfirmDialog
        value={manages ? teams.data?.find((team) => team.id === search.delete) : undefined}
        onClose={close}
        title={(team) => `Delete ${team.name}?`}
        description={() => "Its assignments stop applying to its members. The members stay in the organization."}
        confirmLabel="Delete team"
        pendingLabel="Deleting…"
        errorTitle={(team) => `Could not delete ${team.name}`}
        onConfirm={(team) => Api.run((api) => api.teams.delete({ params: { teamId: team.id } }))}
        // Its rules and shared credentials go with it.
        invalidates={[Api.keys.teams, Api.keys.rules, Api.keys.selection, Api.keys.credentials]}
      />
    </>
  );
}

/** A new team, by name; members are added on its card. */
function NewTeam({ onCreated }: { readonly onCreated: () => void }) {
  const create = useMutation({
    meta: { error: { title: "Could not create the team" }, invalidates: [Api.keys.teams] },
    mutationFn: (name: string) => Api.run((api) => api.teams.create({ payload: { name } })),
  });
  const form = useAppForm({
    defaultValues: { name: "" },
    validators: { onChange: TeamForm },
    onSubmit: ({ value }) => create.mutateAsync(value.name.trim()).then(onCreated, () => undefined),
  });
  return (
    <form className="contents" noValidate onSubmit={submitHandler(form)}>
      <DialogHeader>
        <DialogTitle>New team</DialogTitle>
        <DialogDescription>Add members on its card once it exists.</DialogDescription>
      </DialogHeader>
      <DialogBody>
        <form.AppField name="name">
          {(field) => <field.TextField label="Name" placeholder="e.g. Platform" maxLength={100} autoFocus />}
        </form.AppField>
      </DialogBody>
      <DialogFooter>
        <form.AppForm>
          <form.SubmitButton pendingLabel="Creating…">Create team</form.SubmitButton>
        </form.AppForm>
      </DialogFooter>
    </form>
  );
}

/** A team's new name; its assignments and credentials stay, since they name it by ID. */
function RenameTeam({ team, onRenamed }: { readonly team: Team.Team; readonly onRenamed: () => void }) {
  const rename = useMutation({
    meta: { error: { title: "Could not rename the team" }, invalidates: [Api.keys.teams] },
    mutationFn: (name: string) =>
      Api.run((api) => api.teams.update({ params: { teamId: team.id }, payload: { name } })),
  });
  const form = useAppForm({
    defaultValues: { name: team.name },
    validators: { onChange: TeamForm },
    onSubmit: ({ value }) => rename.mutateAsync(value.name.trim()).then(onRenamed, () => undefined),
  });
  return (
    <form className="contents" noValidate onSubmit={submitHandler(form)}>
      <DialogHeader>
        <DialogTitle>Rename {team.name}</DialogTitle>
        <DialogDescription>Its members, assignments and credentials stay with it.</DialogDescription>
      </DialogHeader>
      <DialogBody>
        <form.AppField name="name">
          {(field) => <field.TextField label="Name" maxLength={100} autoFocus />}
        </form.AppField>
      </DialogBody>
      <DialogFooter>
        <form.AppForm>
          <form.SubmitButton pendingLabel="Saving…">Rename</form.SubmitButton>
        </form.AppForm>
      </DialogFooter>
    </form>
  );
}

const AddMemberForm = formSchema({ userId: Schema.String }, (value) => [
  [["userId"], value.userId !== "", "Choose a member"],
]);

function TeamCard({
  team,
  manages,
  onRename,
  onDelete,
}: {
  readonly team: Team.Team;
  readonly manages: boolean;
  readonly onRename: () => void;
  readonly onDelete: () => void;
}) {
  const rules = useQuery(Api.rules);
  const credentials = useQuery(Api.credentials);
  const assignments = (rules.data ?? []).filter(
    (rule) => Rule.Owner.guards.Team(rule.owner) && rule.owner.teamId === team.id,
  ).length;
  const shared = (credentials.data ?? []).filter(
    (credential) => Credential.Owner.guards.Team(credential.owner) && credential.owner.teamId === team.id,
  );
  const members = useQuery({ ...Api.members, enabled: manages });
  const candidates = (members.data ?? [])
    .filter((member) => !team.members.some((user) => user.id === member.user.id))
    .map((member) => member.user);

  const addMember = useMutation({
    mutationFn: (userId: Session.UserId) =>
      Api.run((api) => api.teams.addMember({ params: { teamId: team.id }, payload: { userId } })),
    meta: { error: { title: "Could not add the member" }, invalidates: [Api.keys.teams, Api.keys.selection] },
  });
  const removeMember = useMutation({
    mutationFn: (userId: Session.UserId) =>
      Api.run((api) => api.teams.removeMember({ params: { teamId: team.id, userId } })),
    meta: { error: { title: "Could not remove the member" }, invalidates: [Api.keys.teams, Api.keys.selection] },
  });
  const form = useAppForm({
    defaultValues: { userId: "" },
    validators: { onChange: AddMemberForm },
    onSubmit: ({ value, formApi }) => {
      const user = candidates.find((candidate) => candidate.id === value.userId);
      return user === undefined
        ? undefined
        : addMember.mutateAsync(user.id).then(
            () => formApi.reset(),
            () => undefined,
          );
    },
  });

  return (
    <Card className="self-start">
      <CardHeader>
        <CardTitle className="truncate">{team.name}</CardTitle>
        {manages ? (
          <CardAction>
            <Button size="icon-sm" variant="ghost" aria-label={`Rename ${team.name}`} title="Rename" onClick={onRename}>
              <Pencil />
            </Button>
            <Button
              size="icon-sm"
              variant="ghost"
              aria-label={`Delete ${team.name}`}
              title="Delete team"
              onClick={onDelete}
            >
              <Trash2 />
            </Button>
          </CardAction>
        ) : null}
      </CardHeader>
      <CardContent className="grid gap-3">
        <p className="text-xs text-muted-foreground">
          <Link to="/access" search={{}} className="underline underline-offset-2">
            {assignments === 1 ? "1 assignment" : `${assignments} assignments`}
          </Link>
          {shared.length === 0 ? null : (
            <>
              {" · "}
              <Link to="/connections" search={{}} className="underline underline-offset-2">
                {shared.length === 1 ? "1 shared credential" : `${shared.length} shared credentials`}
              </Link>
              {`: ${shared.map((credential) => credential.name).join(", ")}`}
            </>
          )}
        </p>
        <div className="divide-y rounded-lg border">
          {team.members.length === 0 ? <p className="px-3 py-3 text-xs text-muted-foreground">No members.</p> : null}
          {team.members.map((user) => (
            <div key={user.id} className="flex items-center gap-3 px-3 py-2">
              <div className="min-w-0 flex-1">
                <div className="truncate font-medium">{user.name}</div>
                <div className="truncate text-xs text-muted-foreground">{user.email}</div>
              </div>
              {manages ? (
                <Button
                  size="icon-sm"
                  variant="ghost"
                  aria-label={`Remove ${user.name}`}
                  disabled={removeMember.isPending}
                  onClick={() => removeMember.mutate(user.id)}
                >
                  <X />
                </Button>
              ) : null}
            </div>
          ))}
        </div>
        {manages ? (
          <form className="flex items-start gap-2" noValidate onSubmit={submitHandler(form)}>
            <form.AppField name="userId">
              {(field) => (
                <field.ComboboxField
                  className="min-w-0 flex-1"
                  disabled={candidates.length === 0}
                  placeholder={candidates.length === 0 ? "Everyone is in this team" : "Add a member…"}
                  options={candidates.map((user) => ({ value: user.id, label: user.name, detail: user.email }))}
                />
              )}
            </form.AppField>
            <form.AppForm>
              <form.SubmitButton variant="outline">
                <Plus />
                Add
              </form.SubmitButton>
            </form.AppForm>
          </form>
        ) : null}
        <LoadAlert query={members} what="the members" />
      </CardContent>
    </Card>
  );
}
