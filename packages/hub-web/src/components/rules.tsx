/**
 * Rules in the web app: a row per named rule (enabled toggle, name, description, context, conditions, priority,
 * expiry, target lists, and tool policy tightenings) and the dialog that creates or edits one.
 */
import type * as Bundle from "@agx-hub/domain/Bundle";
import type * as Organization from "@agx-hub/domain/Organization";
import * as Rule from "@agx-hub/domain/Rule";
import { useMutation } from "@tanstack/react-query";
import * as Match from "effect/Match";
import * as Schema from "effect/Schema";
import { Lock, MapPin, Pencil, Trash2 } from "lucide-react";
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
  tighteningTargetLabel,
} from "#/components/config.tsx";
import type { Names } from "#/components/config.tsx";
import { ConfirmDialog } from "#/components/confirm.tsx";
import { RouteDialog, useSearchDialogs } from "#/components/route-dialog.tsx";
import { Badge } from "#/components/ui/badge.tsx";
import { Button } from "#/components/ui/button.tsx";
import { Switch } from "#/components/ui/switch.tsx";
import { RuleEditor } from "#/components/rule-editor.tsx";
import type { RuleDefaults } from "#/components/rule-editor.tsx";
import { cn } from "cn";

export const RuleSearch = Schema.Struct({
  rule: Schema.optional(Schema.String),
  deleteRule: Schema.optional(Schema.String),
});

export const useRuleDialogs = () => useSearchDialogs(RuleSearch);
type RuleDialogs = ReturnType<typeof useRuleDialogs>;

/** One named rule in a few scannable lines: toggle, name & description, context/conditions, actions, tightenings. */
export function RuleRow({
  rule,
  names,
  owner,
  highlight,
  editable,
  showContext = true,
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
  /** Hide the context chip when the list is already grouped under that context. */
  readonly showContext?: boolean | undefined;
  readonly onEdit: () => void;
  readonly onDelete: () => void;
}) {
  const toggleEnabled = useMutation({
    mutationFn: (enabled: boolean) => runtime.runPromise(Rules.edit(rule.id, { enabled })),
    meta: { error: { title: `Could not update ${rule.name}` }, invalidates: Api.ruleChanges },
  });
  const text = ruleText(rule, names);
  const hasConditions = Rule.conditionCount(rule.when) > 0;
  return (
    <div className={cn("grid gap-2 px-4 py-3 transition-opacity", !rule.enabled && "opacity-60")}>
      <div className="flex items-start gap-3 text-sm">
        {editable ? (
          <Switch
            size="sm"
            className="mt-0.5 shrink-0"
            checked={rule.enabled}
            disabled={toggleEnabled.isPending}
            aria-label={`${rule.enabled ? "Disable" : "Enable"} rule ${rule.name}`}
            onCheckedChange={(checked) => toggleEnabled.mutate(checked)}
          />
        ) : null}
        <div className="grid min-w-0 flex-1 gap-1.5">
          <div className="flex min-w-0 flex-wrap items-center gap-1.5">
            <span className="max-w-full truncate font-medium">{rule.name}</span>
            {!rule.enabled ? <Badge variant="outline">disabled</Badge> : null}
            {Match.value(rule.kind).pipe(
              Match.when("quick", () => (
                <Badge variant="outline" className="font-normal text-muted-foreground">
                  quick toggle
                </Badge>
              )),
              Match.when("grant", () => (
                <Badge variant="outline" className="font-normal text-muted-foreground">
                  access grant
                </Badge>
              )),
              Match.when("manual", () => null),
              Match.exhaustive,
            )}
            {rule.priority !== 0 ? (
              <Badge variant="secondary" className="font-mono text-xs" title="Higher priority overrides lower priority">
                p{rule.priority > 0 ? `+${rule.priority}` : rule.priority}
              </Badge>
            ) : null}
            {owner === undefined ? null : (
              <Badge variant="outline" className="font-normal text-muted-foreground" title={owner}>
                {owner}
              </Badge>
            )}
            {showContext && rule.contextId !== null ? (
              <Badge variant="secondary" className="gap-1 font-normal">
                <MapPin className="size-3" />
                {names.contextName(rule.contextId)}
              </Badge>
            ) : null}
            {hasConditions || (showContext && rule.contextId === null) ? (
              <ConditionChips when={rule.when} emptyLabel={showContext ? "Global" : null} />
            ) : null}
            <ExpiryBadge expiresAt={rule.expiresAt} />
          </div>
          {rule.description === "" ? null : <p className="text-xs text-muted-foreground">{rule.description}</p>}
          {Rule.lists
            .filter((list) => rule[list].length > 0)
            .map((list) => (
              <div key={list} className="flex min-w-0 flex-wrap items-center gap-1.5">
                <ActionBadge action={Rule.actionOf[list]} />
                {list === "on" && cascades(rule.owner) ? <ModeBadge mode={rule.mode} /> : null}
                <TargetChips targets={rule[list]} names={names} highlight={highlight} />
              </div>
            ))}
          {Object.entries(rule.tighten).map(([key, policy]) => (
            <p key={key} className="text-xs text-muted-foreground">
              Tightens <span className="font-medium text-foreground">{tighteningTargetLabel(key, names)}</span>:{" "}
              {policyText(policy)}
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
 * delete confirmation (`?deleteRule=<id>`).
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
        title={(rule) => `Delete "${rule.name}"?`}
        description={(rule) => `${ruleText(rule, names)}. What it turns on or off goes back to what other rules say.`}
        confirmLabel="Delete rule"
        pendingLabel="Deleting…"
        errorTitle={() => "Could not delete the rule"}
        onConfirm={(rule) => runtime.runPromise(Rules.remove(rule.id))}
        invalidates={Api.ruleChanges}
      />
    </>
  );
}
