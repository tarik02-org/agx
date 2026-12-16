import * as Rule from "@agx-hub/domain/Rule";
import type * as Bundle from "@agx-hub/domain/Bundle";
import { useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { Plus } from "lucide-react";
import * as Api from "#/api/Api.ts";
import { itemKey, useNames } from "#/components/config.tsx";
import { LoadAlert } from "#/components/errors.tsx";
import { InfoTip } from "#/components/info-tip.tsx";
import { RuleDialog, RuleRow, useRuleDialogs } from "#/components/rules.tsx";
import { Button } from "#/components/ui/button.tsx";
import { Skeleton } from "#/components/ui/skeleton.tsx";

/** Whether a rule names this resource (with any connection), bundle or tag among its targets. */
const hasTarget = (rule: Rule.Rule, item: Bundle.Item): boolean =>
  Rule.targetsOf(rule).some(({ target }) => itemKey(target) === itemKey(item));

const groups: ReadonlyArray<{ readonly owner: Rule.OwnerKind; readonly label: string }> = [
  { owner: "org", label: "Organization" },
  { owner: "team", label: "Teams" },
  { owner: "user", label: "People" },
];

/**
 * Who gets a resource or bundle: the rules that name it among their targets, by owner, one row each with its
 * conditions, cascade mode and the rest of its batch. Owners and admins add, edit and delete organization, team and
 * people's rules here; everyone sees their own rules for it, and edits or deletes them here or on My setup. The rule
 * dialog is the page's `?rule=` search parameter.
 */
export function WhoGetsIt({ target, manages }: { readonly target: Bundle.Item; readonly manages: boolean }) {
  const names = useNames();
  const rules = useQuery(Api.rules);
  const people = useQuery({ ...Api.peopleRules, enabled: manages });
  const members = useQuery({ ...Api.members, enabled: manages });
  const me = useQuery(Api.me);
  const dialog = useRuleDialogs();
  const all = [...(rules.data ?? []), ...(people.data ?? [])].filter(
    (rule, index, list) => list.findIndex((other) => other.id === rule.id) === index,
  );
  const matching = all.filter((rule) => hasTarget(rule, target));
  const myId = me.data?.user.id;
  const personName = (userId: string | null) =>
    userId === null || userId === myId
      ? "You"
      : (members.data?.find((member) => member.user.id === userId)?.user.name ?? "A former member");

  return (
    <div className="grid gap-4">
      <div className="flex items-center gap-1.5">
        <h3 className="text-sm font-medium">Rules</h3>
        <InfoTip label="How rules apply">
          Rules apply from the organization to teams to each person, where their conditions hold; a team&apos;s{" "}
          <span className="font-medium">enforce</span> cannot be removed by its members,{" "}
          <span className="font-medium">default</span> is on until they turn it off, and{" "}
          <span className="font-medium">optional</span> is off until they turn it on. A rule may instead put it{" "}
          <span className="font-medium">on request</span>: harnesses see it by name and ask before using it. Rules may
          also tighten an MCP server&apos;s tool policy where they apply; calls get the strictest of the server&apos;s
          own policy and every tightening, so a block on the server always holds.
        </InfoTip>
      </div>
      <LoadAlert query={rules} what="the rules" />
      {manages ? <LoadAlert query={people} what="people's rules" /> : null}
      {manages ? <LoadAlert query={members} what="the members" /> : null}
      <div className="divide-y rounded-lg border">
        {groups.map((group) => {
          const inGroup = matching.filter((rule) => Rule.ownerKindOf(rule.owner) === group.owner);
          return (
            <section key={group.owner} className="grid py-1">
              <h3 className="flex items-center gap-2 px-4 pt-1.5 text-xs font-medium text-muted-foreground">
                {group.label}
                {group.owner === "user" && !manages ? <span className="font-normal">(yours)</span> : null}
              </h3>
              {rules.isPending ? <Skeleton className="mx-4 my-1.5 h-8" /> : null}
              {!rules.isPending && inGroup.length === 0 ? (
                <p className="px-4 py-1.5 text-sm text-muted-foreground">No rule.</p>
              ) : null}
              {inGroup.map((rule) => {
                const own = rule.userId !== null && rule.userId === myId;
                return (
                  <RuleRow
                    key={rule.id}
                    rule={rule}
                    names={names}
                    owner={Rule.Owner.match(rule.owner, {
                      Org: () => "Everyone",
                      Team: (team) => names.teamName(team.teamId),
                      User: () => (own ? "You" : personName(rule.userId)),
                    })}
                    highlight={target}
                    editable={own || manages}
                    onEdit={() => dialog.open({ rule: rule.id })}
                    onDelete={() => dialog.open({ deleteRule: rule.id })}
                  />
                );
              })}
            </section>
          );
        })}
      </div>
      {manages ? (
        <Button className="w-fit" variant="outline" onClick={() => dialog.open({ rule: "new" })}>
          <Plus />
          Assign
        </Button>
      ) : null}
      <p className="text-xs text-muted-foreground">
        Turn things on or off for yourself, per client, project or context tag, on{" "}
        <Link to="/setup" className="text-foreground underline underline-offset-4">
          My setup
        </Link>
        .
      </p>
      <RuleDialog
        dialogs={dialog}
        rules={all}
        names={names}
        defaults={{ owner: Rule.Owner.cases.Org.make({}), targets: [target] }}
        members={manages ? (members.data ?? []) : undefined}
      />
    </div>
  );
}
