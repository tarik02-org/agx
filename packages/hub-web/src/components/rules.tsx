/**
 * Rules in the web app: a row per rule (owner, conditions, expiry, its lists of targets with the mode of what it turns
 * on, and the tool policies it tightens) and the dialog that creates or edits one. A rule is one batch: the targets it
 * turns on, offers on request and turns off under its owner, conditions and mode. The dialogs are route state: `?rule=new`,
 * `?rule=<ruleId>` or `?deleteRule=<ruleId>` on every page that lists rules.
 */
import type * as Bundle from "@agx-hub/domain/Bundle";
import type * as Organization from "@agx-hub/domain/Organization";
import * as Rule from "@agx-hub/domain/Rule";
import * as Schema from "effect/Schema";
import { Lock, Pencil, Trash2 } from "lucide-react";
import * as Api from "#/api/Api.ts";
import * as Rules from "#/api/Rules.ts";
import { runtime } from "#/api/runtime.ts";
import {
  ActionBadge,
  cascades,
  ConditionChips,
  ExpiryBadge,
  ModeBadge,
  policyText,
  ruleText,
  TargetChips,
} from "#/components/config.tsx";
import type { Names } from "#/components/config.tsx";
import { ConfirmDialog } from "#/components/confirm.tsx";
import { RouteDialog, useSearchDialogs } from "#/components/route-dialog.tsx";
import { Button } from "#/components/ui/button.tsx";
import { RuleEditor } from "#/components/rule-editor.tsx";
import type { RuleDefaults } from "#/components/rule-editor.tsx";

/**
 * The search parameters of pages that list rules: the rule dialog (`new`, or the ID of the rule being edited), and the
 * delete confirmation of a rule.
 */
export const RuleSearch = Schema.Struct({
  rule: Schema.optional(Schema.String),
  deleteRule: Schema.optional(Schema.String),
});

/** The rule dialogs of the current page, through its search parameters. */
export const useRuleDialogs = () => useSearchDialogs(RuleSearch);
type RuleDialogs = ReturnType<typeof useRuleDialogs>;

/** What a rule change affects: the rules, and every selection explained from them. */

/** One rule in a few lines: whose, its conditions, then each list of targets; edit and delete. */
export function RuleRow({
  rule,
  names,
  owner,
  highlight,
  editable,
  onEdit,
  onDelete,
}: {
  readonly rule: Rule.Rule;
  readonly names: Names;
  /** Whose rule it is, where the list mixes owners. */
  readonly owner?: string | undefined;
  /** The target the list is about, marked among the rule's. */
  readonly highlight?: Bundle.Item | undefined;
  readonly editable: boolean;
  readonly onEdit: () => void;
  readonly onDelete: () => void;
}) {
  const text = ruleText(rule, names);
  return (
    <div className="grid gap-2 px-4 py-2.5">
      <div className="flex items-start gap-3 text-sm">
        <div className="grid min-w-0 flex-1 gap-1.5">
          <div className="flex min-w-0 flex-wrap items-center gap-1.5">
            {owner === undefined ? null : (
              <span className="max-w-48 truncate font-medium" title={owner}>
                {owner}
              </span>
            )}
            <ConditionChips when={rule.when} />
            <ExpiryBadge expiresAt={rule.expiresAt} />
          </div>
          {Rule.lists
            .filter((list) => rule[list].length > 0)
            .map((list) => (
              <div key={list} className="flex min-w-0 flex-wrap items-center gap-1.5">
                <ActionBadge action={Rule.actionOf[list]} />
                {list === "on" && cascades(rule.owner) ? <ModeBadge mode={rule.mode} /> : null}
                <TargetChips targets={rule[list]} names={names} highlight={highlight} />
              </div>
            ))}
          {Object.entries(rule.tighten).map(([resourceId, policy]) => (
            <p key={resourceId} className="text-xs text-muted-foreground">
              Tightens {names.resourceName(resourceId)}: {policyText(policy)}
            </p>
          ))}
        </div>
        {editable ? (
          <span className="flex shrink-0">
            <Button size="icon-sm" variant="ghost" aria-label={`Edit the rule: ${text}`} title="Edit" onClick={onEdit}>
              <Pencil />
            </Button>
            <Button
              size="icon-sm"
              variant="ghost"
              aria-label={`Delete the rule: ${text}`}
              title="Delete"
              onClick={onDelete}
            >
              <Trash2 />
            </Button>
          </span>
        ) : (
          <Lock className="mt-1 size-3.5 shrink-0 text-muted-foreground" aria-label="Managed by owners and admins" />
        )}
      </div>
    </div>
  );
}

/**
 * The dialogs of a page's rules: the one that adds a rule (`?rule=new`) or edits one (a rule ID among `rules`), and the
 * delete confirmation (`?deleteRule=<id>`). `members` lets owners and admins choose whose rule it is (the
 * organization, a team, a person); without it the rule is the signed-in user's.
 */
export function RuleDialog({
  dialogs,
  rules,
  names,
  defaults = {},
  members,
}: {
  readonly dialogs: RuleDialogs;
  readonly rules: ReadonlyArray<Rule.Rule>;
  readonly names: Names;
  readonly defaults?: RuleDefaults | undefined;
  readonly members?: ReadonlyArray<Organization.Member> | undefined;
}) {
  const { rule: value, deleteRule } = dialogs.value;
  // An ID no list has (deleted, or still loading) opens nothing.
  const shown = value === "new" ? value : rules.find((candidate) => candidate.id === value)?.id;
  return (
    <>
      <RouteDialog value={shown} onClose={dialogs.close} className="sm:max-w-2xl">
        {(id) => (
          <RuleEditor
            key={id}
            rule={rules.find((candidate) => candidate.id === id)}
            names={names}
            defaults={defaults}
            members={members}
            onSaved={dialogs.close}
          />
        )}
      </RouteDialog>
      <ConfirmDialog
        value={rules.find((candidate) => candidate.id === deleteRule)}
        onClose={dialogs.close}
        title={() => "Delete this rule?"}
        description={(rule) =>
          `${ruleText(rule, names)}. What it turns on or off goes back to what the rules before it say.`
        }
        confirmLabel="Delete rule"
        pendingLabel="Deleting…"
        errorTitle={() => "Could not delete the rule"}
        onConfirm={(rule) => runtime.runPromise(Rules.remove(rule.id))}
        invalidates={Api.ruleChanges}
      />
    </>
  );
}
