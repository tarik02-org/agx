import * as Organization from "@agx-hub/domain/Organization";
import * as Session from "@agx-hub/domain/Session";
import { useMutation, useQuery } from "@tanstack/react-query";
import { createFileRoute, Link } from "@tanstack/react-router";
import * as DateTime from "effect/DateTime";
import * as Schema from "effect/Schema";
import { Mail, RefreshCw, SearchCheck, UserMinus, X } from "lucide-react";
import * as Api from "#/api/Api.ts";
import * as Members from "#/api/Members.ts";
import { runtime } from "#/api/runtime.ts";
import { ConfirmDialog } from "#/components/confirm.tsx";
import { CopyButton } from "#/components/copy-button.tsx";
import { LoadAlert } from "#/components/errors.tsx";
import { formSchema, submitHandler, useAppForm } from "#/components/form.tsx";
import { InfoTip } from "#/components/info-tip.tsx";
import { ListSkeleton } from "#/components/list.tsx";
import { formatDate, PageHeader, pageTitle } from "#/components/page.tsx";
import { RouteDialog, useSearchDialogs } from "#/components/route-dialog.tsx";
import { Badge } from "#/components/ui/badge.tsx";
import { Button, buttonVariants } from "#/components/ui/button.tsx";
import { Card, CardContent, CardHeader, CardTitle } from "#/components/ui/card.tsx";
import { SelectControl } from "#/components/choice.tsx";
import { DialogBody, DialogCancel, DialogFooter, DialogHeader, DialogTitle } from "#/components/ui/dialog.tsx";
import { cn } from "cn";

const MembersSearch = Schema.Struct({
  /** The invite dialog is open. */
  new: Schema.optional(Schema.Literal("invitation")),
  /** The removal confirmation of this member is open. */
  remove: Schema.optional(Schema.String),
  /** The revoke confirmation of this invitation is open. */
  revoke: Schema.optional(Schema.String),
});

export const Route = createFileRoute("/members")({
  head: () => ({ meta: [{ title: pageTitle("Members") }] }),
  validateSearch: Schema.toStandardSchemaV1(MembersSearch),
  component: MembersPage,
});

const roles: ReadonlyArray<Session.Role> = ["member", "admin", "owner"];

const isEmail = Schema.is(Organization.CreateInvitation.fields.email);

const InviteForm = formSchema({ email: Schema.String, role: Session.Role }, (value) => [
  [["email"], isEmail(value.email.trim()), "Enter an email address"],
]);

const inviteDefaults: typeof InviteForm.Type = { email: "", role: "member" };

function MembersPage() {
  const me = useQuery(Api.me);
  const members = useQuery(Api.members);
  const invitations = useQuery({ ...Api.invitations, enabled: me.data?.organization?.role !== "member" });
  const dialogs = useSearchDialogs(MembersSearch);
  const search = dialogs.value;
  const organization = me.data?.organization ?? null;
  const manages = organization !== null && organization.role !== "member";
  const close = dialogs.close;

  if (me.data !== undefined && organization === null) {
    return (
      <>
        <PageHeader title="Members" />
        <p className="text-sm text-muted-foreground">
          You belong to no organization yet. Open the invitation link an admin sent you to join one.
        </p>
      </>
    );
  }

  const owners = (members.data ?? []).filter((member) => member.role === "owner").length;
  return (
    <>
      <PageHeader
        title="Members"
        description={
          organization === null
            ? undefined
            : `People in ${organization.name}. Owners and admins change their roles, remove them and invite new ones.`
        }
      >
        {manages ? (
          <Button onClick={() => dialogs.open({ new: "invitation" })}>
            <Mail />
            Invite
          </Button>
        ) : null}
      </PageHeader>
      <div className="grid grid-cols-[minmax(0,1fr)] gap-6">
        <LoadAlert query={members} what="the members" />
        {members.isPending ? <ListSkeleton rows={3} /> : null}
        {members.data === undefined ? null : (
          <Card className="py-0">
            <CardContent className="divide-y px-0">
              {members.data.map((member) => (
                <MemberRow
                  key={member.id}
                  member={member}
                  me={me.data?.user.id}
                  myRole={organization?.role ?? "member"}
                  lastOwner={member.role === "owner" && owners <= 1}
                  onRemove={() => dialogs.open({ remove: member.id })}
                />
              ))}
            </CardContent>
          </Card>
        )}
        {manages ? <Invitations invitations={invitations} onRevoke={(id) => dialogs.open({ revoke: id })} /> : null}
      </div>
      <RouteDialog value={manages ? search.new : undefined} onClose={close} className="sm:max-w-md">
        {() => <Invite myRole={organization?.role ?? "member"} onInvited={close} />}
      </RouteDialog>
      <ConfirmDialog
        value={manages ? members.data?.find((member) => member.id === search.remove) : undefined}
        onClose={close}
        title={(member) => `Remove ${member.user.name} from ${organization?.name ?? "the organization"}?`}
        description={() =>
          "They lose access at once. Their clients here are deleted with their API tokens and signed-in harnesses, and their teams, own rules and personal resources go. Inviting them again starts them afresh."
        }
        confirmLabel="Remove member"
        pendingLabel="Removing…"
        errorTitle={(member) => `Could not remove ${member.user.name}`}
        onConfirm={(member) => runtime.runPromise(Members.remove(member.id))}
        invalidates={[Api.keys.members, Api.keys.teams, Api.keys.rules, Api.keys.selection, Api.keys.resources]}
      />
      <ConfirmDialog
        value={manages ? invitations.data?.find((invitation) => invitation.id === search.revoke) : undefined}
        onClose={close}
        title={(invitation) => `Revoke the invitation of ${invitation.email}?`}
        description={() => "Its link stops working. You can invite the address again later."}
        confirmLabel="Revoke invitation"
        pendingLabel="Revoking…"
        errorTitle={() => "Could not revoke the invitation"}
        onConfirm={(invitation) => runtime.runPromise(Members.cancelInvitation(invitation.id))}
        invalidates={[Api.keys.invitations]}
      />
    </>
  );
}

/** Which roles the signed-in user may give: owners any, admins up to admin (Better Auth refuses the rest). */
const assignable: Readonly<Record<Session.Role, ReadonlyArray<Session.Role>>> = {
  owner: roles,
  admin: ["member", "admin"],
  member: [],
};

function MemberRow({
  member,
  me,
  myRole,
  lastOwner,
  onRemove,
}: {
  readonly member: Organization.Member;
  readonly me: Session.UserId | undefined;
  readonly myRole: Session.Role;
  /** The organization's only owner: it must keep one. */
  readonly lastOwner: boolean;
  readonly onRemove: () => void;
}) {
  const changeRole = useMutation({
    mutationFn: (role: Session.Role) => runtime.runPromise(Members.changeRole(member.id, role)),
    meta: {
      error: { title: `Could not change the role of ${member.user.name}` },
      invalidates: [Api.keys.members, Api.keys.selection],
    },
  });
  const self = member.user.id === me;
  const options = assignable[myRole];
  // Admins do not change owners; nobody demotes or removes the last owner.
  const editable = options.length > 0 && !lastOwner && (myRole === "owner" || member.role !== "owner");
  return (
    <div className="grid gap-2 px-4 py-3">
      <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
        <div className="min-w-0 flex-1 basis-48">
          <div className="flex min-w-0 items-center gap-2">
            <span className="truncate font-medium">{member.user.name}</span>
            {self ? <Badge variant="outline">you</Badge> : null}
          </div>
          <div className="truncate text-xs text-muted-foreground">
            {member.user.email} · joined {formatDate(member.createdAt)}
          </div>
        </div>
        {editable ? (
          <SelectControl
            size="sm"
            className="w-28"
            aria-label={`Role of ${member.user.name}`}
            value={member.role}
            disabled={changeRole.isPending}
            options={roles.flatMap((role) =>
              options.includes(role) || role === member.role ? [{ value: role, label: role }] : [],
            )}
            onValueChange={(value) => {
              const role = roles.find((candidate) => candidate === value);
              if (role !== undefined) {
                changeRole.mutate(role);
              }
            }}
          />
        ) : (
          <Badge variant={member.role === "member" ? "secondary" : "default"}>{member.role}</Badge>
        )}
        {options.length > 0 ? (
          <div className="flex">
            {self ? null : (
              <Link
                to="/access"
                search={{ tab: "person", user: member.user.id }}
                className={cn(buttonVariants({ size: "icon", variant: "ghost" }))}
                aria-label={`See what ${member.user.name} gets`}
                title="See what they get"
              >
                <SearchCheck />
              </Link>
            )}
            {editable && !self ? (
              <Button
                size="icon"
                variant="ghost"
                aria-label={`Remove ${member.user.name}`}
                title="Remove from the organization"
                onClick={onRemove}
              >
                <UserMinus />
              </Button>
            ) : null}
          </div>
        ) : null}
      </div>
    </div>
  );
}

/** Invites someone by address and role; the invitation's link is then copied from the list. */
function Invite({ myRole, onInvited }: { readonly myRole: Session.Role; readonly onInvited: () => void }) {
  const invite = useMutation({
    meta: { error: { title: "Could not invite" }, invalidates: [Api.keys.invitations] },
    mutationFn: (payload: Organization.CreateInvitation) => runtime.runPromise(Members.invite(payload)),
  });
  const form = useAppForm({
    defaultValues: inviteDefaults,
    validators: { onChange: InviteForm },
    onSubmit: ({ value }) =>
      invite.mutateAsync({ email: value.email.trim(), role: value.role }).then(onInvited, () => undefined),
  });
  return (
    <form className="contents" noValidate onSubmit={submitHandler(form)}>
      <DialogHeader description="agx hub sends no email yet: copy the invitation link from the list and send it yourself.">
        <DialogTitle>Invite someone</DialogTitle>
      </DialogHeader>
      <DialogBody>
        <form.AppField name="email">
          {(field) => <field.TextField label="Email" type="email" placeholder="name@example.com" autoFocus />}
        </form.AppField>
        <form.AppField name="role">
          {(field) => (
            <field.SelectField
              label="Role"
              options={assignable[myRole].map((candidate) => ({ value: candidate, label: candidate }))}
            />
          )}
        </form.AppField>
      </DialogBody>
      <DialogFooter>
        <DialogCancel />
        <form.AppForm>
          <form.SubmitButton pendingLabel="Inviting…">
            <Mail />
            Invite
          </form.SubmitButton>
        </form.AppForm>
      </DialogFooter>
    </form>
  );
}

function Invitations({
  invitations,
  onRevoke,
}: {
  readonly invitations: ReturnType<typeof useQuery<ReadonlyArray<Organization.Invitation>>>;
  readonly onRevoke: (invitationId: string) => void;
}) {
  return (
    <Card>
      <CardHeader>
        <CardTitle className="flex items-center gap-1.5">
          <span>Invitations</span>
          <InfoTip label="About invitations">
            Pending invitations. agx hub sends no email yet: copy a link and send it yourself; it works for its address
            only.
          </InfoTip>
        </CardTitle>
      </CardHeader>
      <CardContent className="grid gap-4">
        <LoadAlert query={invitations} what="the invitations" />
        {invitations.isPending ? <ListSkeleton rows={1} /> : null}
        {invitations.data === undefined ? null : (
          <div className="divide-y rounded-lg border">
            {invitations.data.length === 0 ? (
              <p className="px-3 py-4 text-sm text-muted-foreground">No pending invitations.</p>
            ) : null}
            {invitations.data.map((invitation) => (
              <InvitationRow key={invitation.id} invitation={invitation} onRevoke={() => onRevoke(invitation.id)} />
            ))}
          </div>
        )}
      </CardContent>
    </Card>
  );
}

function InvitationRow({
  invitation,
  onRevoke,
}: {
  readonly invitation: Organization.Invitation;
  readonly onRevoke: () => void;
}) {
  const link = `${window.location.origin}/invite/${invitation.id}`;
  const renew = useMutation({
    mutationFn: () => runtime.runPromise(Members.resendInvitation(invitation.id)),
    meta: { error: { title: "Could not renew the invitation" }, invalidates: [Api.keys.invitations] },
  });
  const expired = DateTime.isPastUnsafe(invitation.expiresAt);
  return (
    <div className="grid gap-2 px-3 py-2.5">
      <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
        <div className="min-w-0 flex-1 basis-48 text-sm">
          <div className="flex min-w-0 items-center gap-2">
            <span className="truncate">{invitation.email}</span>
            <Badge variant="outline">{invitation.role}</Badge>
            {expired ? <Badge variant="destructive">expired</Badge> : null}
          </div>
          <div className="text-xs text-muted-foreground">
            {expired ? "Expired" : "Expires"} {formatDate(invitation.expiresAt)}
          </div>
        </div>
        <div className="flex items-center gap-1">
          {expired ? (
            <Button size="sm" variant="outline" disabled={renew.isPending} onClick={() => renew.mutate()}>
              <RefreshCw />
              {renew.isPending ? "Renewing…" : "Renew"}
            </Button>
          ) : (
            <CopyButton text={link} label="Copy link" size="sm" />
          )}
          <Button
            size="icon-sm"
            variant="ghost"
            aria-label={`Revoke the invitation of ${invitation.email}`}
            title="Revoke"
            onClick={onRevoke}
          >
            <X />
          </Button>
        </div>
      </div>
    </div>
  );
}
