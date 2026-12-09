/**
 * Who gets a resource, written for one person first: what you add is yours, and you get it. Owners and admins may
 * share it with a team or everyone later; then it becomes the organization's, and its assignments (with cascade modes)
 * are edited here too.
 */
import * as Bundle from "@agx-hub/domain/Bundle";
import * as Resource from "@agx-hub/domain/Resource";
import * as Rule from "@agx-hub/domain/Rule";
import * as Team from "@agx-hub/domain/Team";
import { useMutation, useQuery } from "@tanstack/react-query";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { Link } from "@tanstack/react-router";
import { ChevronDown, Lock, Share2, UserRound } from "lucide-react";
import { useState } from "react";
import * as Api from "#/api/Api.ts";
import { modeDetails, useManages, useNames } from "#/components/config.tsx";
import { requestOf } from "#/components/context-picker.tsx";
import { formSchema, submitHandler, useAppForm } from "#/components/form.tsx";
import { WhoGetsIt } from "#/components/who-gets-it.tsx";
import { Alert, AlertDescription, AlertTitle } from "#/components/ui/alert.tsx";
import { Button } from "#/components/ui/button.tsx";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "#/components/ui/collapsible.tsx";

const modes: ReadonlyArray<Rule.CascadeMode> = ["default", "enforce", "optional"];
const modeLabels: Readonly<Record<Rule.CascadeMode, string>> = {
  default: "On for them",
  enforce: "Always on",
  optional: "Offered",
};

/** What sharing changes: the resources, the rules, and the selections from them. */
export const sharingChanges = [Api.keys.resources, ...Api.ruleChanges];

const ShareRules = formSchema(
  { audience: Schema.Literals(["org", "team"]), teamId: Schema.String, mode: Rule.CascadeMode },
  (value) => [[["teamId"], value.audience !== "team" || value.teamId !== "", "Choose a team"]],
);

const shareDefaults: typeof ShareRules.Type = { audience: "org", teamId: "", mode: "default" };

/** Shares a resource with a team or everyone, for owners and admins. */
export function ShareForm({
  resource,
  onShared,
  compact = false,
}: {
  readonly resource: Resource.Resource;
  readonly onShared?: (() => void) | undefined;
  /** Inside a step of a flow: no heading. */
  readonly compact?: boolean;
}) {
  const names = useNames();
  const share = useMutation({
    mutationFn: (payload: Resource.ShareResource) =>
      Api.run((api) => api.resources.share({ params: { resourceId: resource.id }, payload })),
    meta: { error: { title: "Could not share it" }, invalidates: sharingChanges },
    onSuccess: () => onShared?.(),
  });
  const form = useAppForm({
    defaultValues: shareDefaults,
    validators: { onChange: ShareRules },
    onSubmit: ({ value }) =>
      share
        .mutateAsync(
          value.audience === "team"
            ? Resource.ShareResource.cases.Team.make({ teamId: Team.TeamId.make(value.teamId), mode: value.mode })
            : Resource.ShareResource.cases.Org.make({ mode: value.mode }),
        )
        .then(
          () => undefined,
          () => undefined,
        ),
  });
  return (
    <form className="grid gap-3" noValidate onSubmit={submitHandler(form)}>
      {compact ? null : (
        <p className="text-sm text-muted-foreground">
          Sharing makes it the organization&apos;s: owners and admins manage it, and the people you choose get it.
        </p>
      )}
      <div className="grid gap-3 sm:grid-cols-2">
        <form.AppField name="audience">
          {(field) => (
            <field.SelectField
              label="With"
              options={[
                { value: "org", label: "Everyone in the organization" },
                { value: "team", label: "A team", disabled: names.teams.length === 0 },
              ]}
            />
          )}
        </form.AppField>
        <form.Subscribe selector={(state) => state.values.audience}>
          {(audience) =>
            audience === "team" ? (
              <form.AppField name="teamId">
                {(field) => (
                  <field.ComboboxField
                    label="Team"
                    placeholder="Choose a team…"
                    options={names.teams.map((candidate) => ({ value: candidate.id, label: candidate.name }))}
                  />
                )}
              </form.AppField>
            ) : null
          }
        </form.Subscribe>
        <form.AppField name="mode">
          {(field) => (
            <field.SelectField
              label="For them it is"
              options={modes.map((candidate) => ({
                value: candidate,
                label: modeLabels[candidate],
                detail: modeDetails[candidate],
              }))}
            />
          )}
        </form.AppField>
      </div>
      <form.AppForm>
        <form.Subscribe selector={(state) => [state.values.audience, state.values.teamId] as const}>
          {([audience, teamId]) => (
            <form.SubmitButton className="w-fit" variant="outline" pendingLabel="Sharing…">
              <Share2 />
              {audience === "team"
                ? `Share with ${names.teams.find((candidate) => candidate.id === teamId)?.name ?? "the team"}`
                : "Share with everyone"}
            </form.SubmitButton>
          )}
        </form.Subscribe>
      </form.AppForm>
    </form>
  );
}

/**
 * Whether the resource is on for the signed-in user wherever they connect (their selection without a client or
 * project): by their own rule, or the organization's or a team's.
 */
export function useMine(resource: Resource.Resource) {
  const selection = useQuery(Api.selection(requestOf({}, [])));
  return (selection.data?.selected ?? []).some((entry) => entry.resource.id === resource.id);
}

/** Turns a resource on for the signed-in user, everywhere (a user rule). */
export function useTurnOnForMe(resource: Resource.Resource) {
  return useMutation({
    mutationFn: () =>
      Api.run((api) =>
        resource.ownerId === null
          ? Effect.asVoid(
              api.rules.setState({
                payload: {
                  owner: Rule.Owner.cases.User.make({}),
                  action: "add",
                  targets: [Bundle.Item.cases.Resource.make({ resourceId: resource.id })],
                },
              }),
            )
          : Effect.asVoid(
              api.resources.share({
                params: { resourceId: resource.id },
                payload: Resource.ShareResource.cases.Me.make({}),
              }),
            ),
      ),
    meta: { error: { title: "Could not turn it on" }, invalidates: sharingChanges },
  });
}

/** The sharing tab of a resource's page. */
export function Sharing({ resource }: { readonly resource: Resource.Resource }) {
  const me = useQuery(Api.me);
  const members = useQuery(Api.members);
  const manages = useManages();
  const mine = useMine(resource);
  const turnOn = useTurnOnForMe(resource);
  const [open, setOpen] = useState(false);
  const target = Bundle.Item.cases.Resource.make({ resourceId: resource.id });
  const own = resource.ownerId !== null && resource.ownerId === me.data?.user.id;
  const ownerName =
    members.data?.find((member) => member.user.id === resource.ownerId)?.user.name ?? "the member who added it";

  if (resource.ownerId === null) {
    return (
      <div className="grid gap-4">
        <Alert>
          <Share2 />
          <AlertTitle>Shared in your organization</AlertTitle>
          <AlertDescription>
            {mine ? "It is on for you." : "It is not on for you yet."} The assignments below say who else gets it.
          </AlertDescription>
        </Alert>
        {mine ? null : (
          <Button className="w-fit" disabled={turnOn.isPending} onClick={() => turnOn.mutate()}>
            <UserRound />
            Turn it on for me
          </Button>
        )}
        <WhoGetsIt target={target} manages={manages} />
      </div>
    );
  }
  return (
    <div className="grid gap-4">
      <Alert>
        <Lock />
        <AlertTitle>{own ? "Only you get it" : `Only ${ownerName} gets it`}</AlertTitle>
        <AlertDescription>
          {own
            ? mine
              ? "It is on in your harnesses everywhere. Turn it off for some clients or projects on My setup."
              : "It is yours, but not on yet."
            : "It is their personal resource; you see it because you manage the organization."}
        </AlertDescription>
      </Alert>
      {own && !mine ? (
        <Button className="w-fit" disabled={turnOn.isPending} onClick={() => turnOn.mutate()}>
          <UserRound />
          Turn it on for me
        </Button>
      ) : null}
      {own ? (
        <p className="text-sm text-muted-foreground">
          Fine-tune where it is on in{" "}
          <Link to="/setup" className="text-foreground underline underline-offset-4">
            My setup
          </Link>
          .
        </p>
      ) : null}
      {manages ? (
        <Collapsible open={open} onOpenChange={setOpen} className="grid gap-3 rounded-xl border p-4">
          <CollapsibleTrigger
            render={<Button variant="ghost" className="w-fit justify-start px-0 hover:bg-transparent" />}
          >
            <Share2 />
            Share with others
            <ChevronDown className={open ? "rotate-180 transition-transform" : "transition-transform"} />
          </CollapsibleTrigger>
          <CollapsibleContent>
            <ShareForm resource={resource} />
          </CollapsibleContent>
        </Collapsible>
      ) : null}
    </div>
  );
}
