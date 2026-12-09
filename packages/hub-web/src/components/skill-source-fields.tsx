/**
 * What adding and editing a Git skill source share: the update policies with their refs, and the credential to fetch a
 * private repository with, which can be created on the spot.
 */
import * as Credential from "@agx-hub/domain/Credential";
import type * as Skill from "@agx-hub/domain/Skill";
import { useQuery } from "@tanstack/react-query";
import * as Schema from "effect/Schema";
import { useId } from "react";
import * as Api from "#/api/Api.ts";
import { ComboboxControl } from "#/components/choice.tsx";
import { useManages } from "#/components/config.tsx";
import { FieldFrame, useFieldContext, useFieldError, withFieldGroup } from "#/components/form.tsx";
import { RouteDialog, useSearchDialogs } from "#/components/route-dialog.tsx";
import { isPersonalGit, SharedCredentialForm } from "#/components/shared-credential-form.tsx";

const policies: ReadonlyArray<{
  readonly value: Skill.UpdatePolicy;
  readonly label: string;
  readonly ref: string;
}> = [
  { value: "branch", label: "Track a branch", ref: "Branch, e.g. main" },
  { value: "semver", label: "Follow semver tags", ref: "Range, e.g. ^1.2" },
  { value: "pinned", label: "Pinned", ref: "Commit, tag or branch, resolved once" },
];

/** What the ref field starts with for each policy. */
const defaultRefs: Readonly<Record<Skill.UpdatePolicy, string>> = { branch: "main", semver: "*", pinned: "" };

export const subpathOf = (typed: string) => typed.trim().replaceAll(/^\/+|\/+$/g, "");

/** The search parameter of pages with a Git credential field: its new-credential dialog is open. */
export const CredentialSearch = Schema.Struct({ credential: Schema.optional(Schema.Literal("new")) });

/**
 * Tokens and headers can fetch a private repository: shared ones (which only owners and admins use) or one's own
 * personal Git credentials; connections to MCP servers and OAuth credentials cannot.
 */
const gitKinds: ReadonlyArray<Credential.CredentialKind> = ["bearer", "headers"];

/**
 * The credential of a Git source: `""` for a public repository, else a bearer or headers credential's ID: shared, or
 * the user's own, which makes the source theirs (`Skill.SkillSource.ownerId`). Its dropdown ends with "Add
 * credential…", which opens the new-credential dialog (`CredentialSearch`, spread into the page's search) over the
 * form and picks the credential once it is created.
 */
function GitCredentialField() {
  const dialog = useSearchDialogs(CredentialSearch);
  const field = useFieldContext<string>();
  const id = useId();
  const error = useFieldError(field);
  const credentials = useQuery(Api.credentials);
  const manages = useManages();
  const usable = (credentials.data ?? []).filter(
    (credential) =>
      gitKinds.includes(credential.kind) &&
      (isPersonalGit(credential) || (manages && !Credential.Owner.guards.User(credential.owner))),
  );
  return (
    <FieldFrame
      id={id}
      label="Credential"
      description="A token (sent as HTTP Basic x-access-token) or headers. One of your own makes the source yours: its skills are only yours until an owner or admin shares them."
      error={error}
    >
      <ComboboxControl
        id={id}
        value={field.state.value}
        invalid={error !== undefined}
        onBlur={field.handleBlur}
        onValueChange={(value) => field.handleChange(value)}
        placeholder="None (public repository)"
        searchPlaceholder="Search credentials…"
        options={[
          { value: "", label: "None (public repository)" },
          ...usable.map((credential) => ({
            value: credential.id,
            label: credential.name,
            detail: `${isPersonalGit(credential) ? "Yours" : "Shared"} · ${credential.kind === "bearer" ? "token" : "headers"}`,
          })),
        ]}
        action={{ label: "Add credential…", onSelect: () => dialog.open({ credential: "new" }) }}
      />
      <RouteDialog value={dialog.value.credential} onClose={dialog.close} className="sm:max-w-xl">
        {() => (
          <SharedCredentialForm
            credential={undefined}
            kinds={gitKinds}
            personal
            description="A token or headers that can read the repository, kept encrypted and never shown again; manage it under Connections."
            onSaved={(created) => {
              field.handleChange(created.id);
              dialog.close();
            }}
          />
        )}
      </RouteDialog>
    </FieldFrame>
  );
}

/** What a Git source's fields hold: its directory, update policy and ref, and the credential it is fetched with. */
interface GitSourceValues {
  readonly subpath: string;
  readonly policy: Skill.UpdatePolicy;
  readonly ref: string;
  readonly credential: string;
}

/**
 * A Git source's directory, update policy, ref and credential, in the form that adds a source and the one that edits
 * one. Choosing a policy fills in its usual ref, or for an existing source (`saved`) its own when it goes back to its
 * own policy; `onChanged` hears about every change (adding a source previews it again).
 */
const gitSourceDefaults: GitSourceValues = { subpath: "", policy: "branch", ref: "", credential: "" };
interface GitSourceProps {
  readonly saved?: Pick<Skill.SourceSpec, "policy" | "ref"> | undefined;
  readonly onChanged?: (() => void) | undefined;
}
const gitSourceProps: GitSourceProps = {};

export const GitSourceFields = withFieldGroup({
  defaultValues: gitSourceDefaults,
  props: gitSourceProps,
  render: function Render({ group, saved, onChanged }) {
    const changed = { onChange: () => onChanged?.() };
    return (
      <>
        <div className="grid gap-4 sm:grid-cols-3">
          <group.AppField name="subpath" listeners={changed}>
            {(field) => <field.TextField label="Directory" inputClassName="font-mono" placeholder="(root)" />}
          </group.AppField>
          <group.AppField
            name="policy"
            listeners={{
              onChange: ({ value }) => {
                group.setFieldValue(
                  "ref",
                  saved !== undefined && value === saved.policy ? saved.ref : defaultRefs[value],
                );
                onChanged?.();
              },
            }}
          >
            {(field) => (
              <field.SelectField
                label="Updates"
                options={policies.map((candidate) => ({ value: candidate.value, label: candidate.label }))}
              />
            )}
          </group.AppField>
          <group.Subscribe selector={(state) => state.values.policy}>
            {(policy) => (
              <group.AppField name="ref" listeners={changed}>
                {(field) => (
                  <field.TextField
                    label="Ref"
                    inputClassName="font-mono"
                    placeholder={policies.find((candidate) => candidate.value === policy)?.ref}
                  />
                )}
              </group.AppField>
            )}
          </group.Subscribe>
        </div>
        <group.AppField name="credential" listeners={changed}>
          {() => <GitCredentialField />}
        </group.AppField>
      </>
    );
  },
});

/** `GitSourceFields` over a form whose values hold them under the same names. */
export const gitSourceFields = { subpath: "subpath", policy: "policy", ref: "ref", credential: "credential" } as const;
