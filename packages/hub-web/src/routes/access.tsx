import * as Rule from "@agx-hub/domain/Rule";
import { useQuery } from "@tanstack/react-query";
import { createFileRoute, Link } from "@tanstack/react-router";
import * as Schema from "effect/Schema";
import { Building2, Plus } from "lucide-react";
import * as Api from "#/api/Api.ts";
import { useManages, useNames } from "#/components/config.tsx";
import { ContextPicker, contextKey, ContextSearch, clientsOf, requestOf } from "#/components/context-picker.tsx";
import { LoadAlert } from "#/components/errors.tsx";
import { InfoTip } from "#/components/info-tip.tsx";
import { EmptyState, ListSkeleton } from "#/components/list.tsx";
import { Loading, PageHeader, pageTitle } from "#/components/page.tsx";
import { RuleDialog, RuleRow, RuleSearch, useRuleDialogs } from "#/components/rules.tsx";
import { SelectionView } from "#/components/selection-view.tsx";
import { Button, buttonVariants } from "#/components/ui/button.tsx";
import { Card, CardContent, CardHeader, CardTitle } from "#/components/ui/card.tsx";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "#/components/ui/tabs.tsx";
import { cn } from "cn";

const AccessSearch = Schema.Struct({
  /** `person`: what one member gets (owners and admins); the organization's assignments when absent. */
  tab: Schema.optional(Schema.Literal("person")),
  ...ContextSearch.fields,
  ...RuleSearch.fields,
});

export const Route = createFileRoute("/access")({
  head: () => ({ meta: [{ title: pageTitle("Who gets what") }] }),
  validateSearch: Schema.toStandardSchemaV1(AccessSearch),
  component: Access,
});

/**
 * Who gets what: the organization's assignments (to everyone, each team, and for owners and admins each person),
 * and for owners and admins a person's whole selection, explained.
 */
function Access() {
  const manages = useManages();
  const search = Route.useSearch();
  const navigate = Route.useNavigate();
  const tab = manages && search.tab === "person" ? "person" : "assignments";
  return (
    <>
      <PageHeader
        title="Who gets what"
        description="The organization's assignments: what everyone, each team and each person gets, and how strictly."
      >
        {manages && tab === "assignments" ? <AddRule /> : null}
      </PageHeader>
      {manages ? (
        <Tabs
          value={tab}
          onValueChange={(value) =>
            void navigate({ search: value === "person" ? { tab: "person" } : {}, replace: true })
          }
        >
          <TabsList className="mb-4">
            <TabsTrigger value="assignments" className="px-3">
              Assignments
            </TabsTrigger>
            <TabsTrigger value="person" className="px-3">
              One person
            </TabsTrigger>
          </TabsList>
          <TabsContent value="assignments">
            <Assignments />
          </TabsContent>
          <TabsContent value="person">
            <Person />
          </TabsContent>
        </Tabs>
      ) : (
        <Assignments />
      )}
    </>
  );
}

/** What one member gets for a client and project of theirs, with the rules that put each thing there. */
function Person() {
  const names = useNames();
  const search = Route.useSearch();
  const navigate = Route.useNavigate();
  const me = useQuery(Api.me);
  const members = useQuery(Api.members);
  const sources = useQuery(Api.skillSources);
  const clients = useQuery({ ...clientsOf(search.user), enabled: search.user !== undefined });
  const request = requestOf(search, clients.data ?? []);
  const selection = useQuery({
    ...Api.selection(request),
    enabled: search.user !== undefined && (clients.isSuccess || clients.isError),
  });
  const context: ContextSearch = {
    user: search.user,
    client: search.client,
    path: search.path,
    remote: search.remote,
    signals: search.signals,
  };
  return (
    <>
      <Card className="mb-6">
        <CardContent>
          <ContextPicker
            key={contextKey(context)}
            search={context}
            submitLabel="Explain"
            people={members.data ?? []}
            me={me.data?.user.id}
            onApply={(next) => void navigate({ search: { tab: "person", ...next } })}
          />
        </CardContent>
      </Card>
      <LoadAlert query={members} what="the members" className="mb-4" />
      <LoadAlert query={clients} what="their clients" className="mb-4" />
      <LoadAlert query={selection} what="their selection" className="mb-4" />
      {search.user === undefined ? (
        <p className="rounded-lg border border-dashed px-4 py-6 text-sm text-muted-foreground">
          Choose a person to see exactly what their harnesses get, and why. What you get is on My setup.
        </p>
      ) : null}
      {search.user !== undefined && selection.isPending ? <Loading /> : null}
      {search.user === undefined || selection.data === undefined ? null : (
        <SelectionView
          selection={selection.data}
          names={names}
          whose="Their"
          sources={sources.data ?? []}
          connections={undefined}
        />
      )}
    </>
  );
}

function AddRule() {
  const dialog = useRuleDialogs();
  return (
    <Button onClick={() => dialog.open({ rule: "new" })}>
      <Plus />
      Add a rule
    </Button>
  );
}

/** The organization's assignments in one place: to everyone, to each team, and (for owners and admins) to people. */
function Assignments() {
  const names = useNames();
  const manages = useManages();
  const rules = useQuery(Api.rules);
  const people = useQuery({ ...Api.peopleRules, enabled: manages });
  const members = useQuery({ ...Api.members, enabled: manages });
  const dialog = useRuleDialogs();
  const shared = (rules.data ?? []).filter((rule) => Rule.Owner.isAnyOf(["Org", "Team"])(rule.owner));
  const groups = [
    {
      key: "org",
      title: "Everyone in the organization",
      description: "What every member gets, unless a team or they change it.",
      rules: shared.filter((rule) => Rule.Owner.guards.Org(rule.owner)),
    },
    ...names.teams.map((team) => ({
      key: team.id,
      title: `Team ${team.name}`,
      description: `What the ${team.members.length} member${team.members.length === 1 ? "" : "s"} of ${team.name} get.`,
      rules: shared.filter((rule) => Rule.teamOf(rule.owner) === team.id),
    })),
    ...(manages
      ? (members.data ?? []).flatMap((member) => {
          const own = (people.data ?? []).filter((rule) => rule.userId === member.user.id);
          return own.length === 0
            ? []
            : [
                {
                  key: member.user.id,
                  title: member.user.name,
                  description: `${member.user.email}: their own choices.`,
                  rules: own,
                },
              ];
        })
      : []),
  ];
  const any = groups.some((group) => group.rules.length > 0);

  return (
    <>
      <LoadAlert query={rules} what="the assignments" className="mb-4" />
      {rules.isPending ? <ListSkeleton rows={3} /> : null}
      {rules.isSuccess && !any ? (
        <EmptyState
          icon={Building2}
          title="Nothing is shared yet"
          description="Everything anyone added is theirs alone. Share an MCP server, skill or bundle from its Sharing tab to hand it to a team or everyone."
        >
          <Link to="/servers" search={{}} className={cn(buttonVariants({ variant: "outline" }))}>
            Go to MCP servers
          </Link>
        </EmptyState>
      ) : null}
      <div className="grid gap-4">
        {groups.flatMap((group) =>
          group.rules.length === 0
            ? []
            : [
                <Card key={group.key} className="gap-0 py-0">
                  <CardHeader className="py-3">
                    <CardTitle className="flex items-center gap-1.5 text-sm">
                      <span>{group.title}</span>
                      <InfoTip label={`About ${group.title}`}>{group.description}</InfoTip>
                    </CardTitle>
                  </CardHeader>
                  <CardContent className="divide-y border-t px-0">
                    {group.rules.map((rule) => (
                      <RuleRow
                        key={rule.id}
                        rule={rule}
                        names={names}
                        editable={manages}
                        onEdit={() => dialog.open({ rule: rule.id })}
                        onDelete={() => dialog.open({ deleteRule: rule.id })}
                      />
                    ))}
                  </CardContent>
                </Card>,
              ],
        )}
      </div>
      {manages ? (
        <RuleDialog
          dialogs={dialog}
          rules={[...(rules.data ?? []), ...(people.data ?? [])]}
          names={names}
          defaults={{ owner: Rule.Owner.cases.Org.make({}) }}
          members={members.data ?? []}
        />
      ) : null}
    </>
  );
}
