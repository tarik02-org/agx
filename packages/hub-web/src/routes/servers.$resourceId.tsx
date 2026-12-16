import * as Bundle from "@agx-hub/domain/Bundle";
import type * as NamedContext from "@agx-hub/domain/NamedContext";
import * as Resource from "@agx-hub/domain/Resource";
import * as Rule from "@agx-hub/domain/Rule";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { createFileRoute, Link, useNavigate, useRouter } from "@tanstack/react-router";
import * as Schema from "effect/Schema";
import { Globe, MapPin, Trash2 } from "lucide-react";
import { useMemo } from "react";
import * as Api from "#/api/Api.ts";
import * as Resources from "#/api/Resources.ts";
import * as Rules from "#/api/Rules.ts";
import { runtime } from "#/api/runtime.ts";
import * as Servers from "#/api/Servers.ts";
import { useManages, useNames, useTeamMode } from "#/components/config.tsx";
import { ConfirmDialog } from "#/components/confirm.tsx";
import { ErrorAlert, LoadAlert } from "#/components/errors.tsx";
import { formSchema, submitHandler, useAppForm, useFieldContext, useFieldError } from "#/components/form.tsx";
import { InfoTip } from "#/components/info-tip.tsx";
import { Loading, PageHeader, pageTitle } from "#/components/page.tsx";
import { useSearchDialogs } from "#/components/route-dialog.tsx";
import {
  AuthMethodsEditor,
  authProblem,
  authSpecOf,
  AuthValues,
  authValuesOf,
  clientSecretsOf,
} from "#/components/server-auth.tsx";
import { connectionChanges } from "#/components/oauth-connect.tsx";
import { ServerConnectionsCard } from "#/components/server-connect.tsx";
import { changeSpec, ServerTools } from "#/components/server-tools.tsx";
import { Sharing } from "#/components/sharing.tsx";
import { TagBadges, tagSuggestions } from "#/components/tags.tsx";
import { Badge } from "#/components/ui/badge.tsx";
import { Button, buttonVariants } from "#/components/ui/button.tsx";
import { Card, CardAction, CardContent, CardHeader, CardTitle } from "#/components/ui/card.tsx";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "#/components/ui/tabs.tsx";
import { ToggleGroup, ToggleGroupItem } from "#/components/ui/toggle-group.tsx";
import { hostOf } from "#/components/server-labels.ts";
import { RuleSearch } from "#/components/rules.tsx";
import { cn } from "cn";

const ServerTab = Schema.Literals(["configure", "settings", "overview", "auth", "tools", "sharing"]);
type ServerTab = typeof ServerTab.Type;
type ActiveTab = "configure" | "settings";

const normalizeTab = (tab: ServerTab | undefined): ActiveTab =>
  tab === "settings" || tab === "overview" || tab === "auth" || tab === "sharing" ? "settings" : "configure";

const ServerDialogs = Schema.Struct({ delete: Schema.optional(Schema.Literal("server")) });

const ServerSearch = Schema.Struct({
  tab: Schema.optional(ServerTab),
  ...ServerDialogs.fields,
  ...RuleSearch.fields,
});

export const Route = createFileRoute("/servers/$resourceId")({
  head: () => ({ meta: [{ title: pageTitle("MCP server") }] }),
  validateSearch: Schema.toStandardSchemaV1(ServerSearch),
  component: ServerPage,
});

type McpSpec = typeof Resource.ResourceSpec.cases.McpServer.Type;

function ServerPage() {
  const { resourceId } = Route.useParams();
  const search = Route.useSearch();
  const navigate = Route.useNavigate();
  const goTo = useNavigate();
  const router = useRouter();
  const dialogs = useSearchDialogs(ServerDialogs);
  const queryClient = useQueryClient();
  const resources = useQuery(Api.resources);
  const me = useQuery(Api.me);
  const manages = useManages();
  const teamMode = useTeamMode();
  const resource = resources.data?.find((candidate) => candidate.id === resourceId);
  const spec = resource === undefined ? undefined : Resource.mcpServerSpecOf(resource.spec);

  if (resource === undefined || spec === undefined) {
    return (
      <>
        <PageHeader title="MCP server" crumbs={crumbs} />
        {resources.isPending ? (
          <Loading />
        ) : resources.isError ? (
          <LoadAlert query={resources} what="the server" />
        ) : (
          <ErrorAlert error={new Resource.ResourceNotFound({ resourceId })} title="Could not open the server" />
        )}
      </>
    );
  }
  const editable = manages || (resource.ownerId !== null && resource.ownerId === me.data?.user.id);
  const tab = normalizeTab(search.tab);
  const setTab = (next: ActiveTab) => void navigate({ search: (prev) => ({ ...prev, tab: next }), replace: true });
  const returnTo = router.buildLocation({
    to: "/servers/$resourceId",
    params: { resourceId: resource.id },
    search: { tab: "configure" },
  }).href;

  return (
    <>
      <PageHeader
        title={resource.name}
        crumbs={crumbs}
        description={
          <span className="flex flex-wrap items-center gap-2">
            <span className="font-mono">{hostOf(spec.url)}</span>
            {resource.draft ? <Badge variant="outline">Unfinished</Badge> : null}
            <TagBadges resource={resource} />
          </span>
        }
      >
        {editable ? (
          <Button variant="ghost" onClick={() => dialogs.open({ delete: "server" })}>
            <Trash2 />
            Delete
          </Button>
        ) : null}
      </PageHeader>
      <Tabs value={tab} onValueChange={(value) => setTab(value === "settings" ? "settings" : "configure")}>
        <TabsList className="mb-4 w-full justify-start overflow-x-auto sm:w-fit">
          <TabsTrigger value="configure" className="px-3">
            Configure
          </TabsTrigger>
          <TabsTrigger value="settings" className="px-3">
            Auth & Settings
          </TabsTrigger>
        </TabsList>
        <TabsContent value="configure" className="grid gap-6">
          <ServerConnectionsCard resourceId={resource.id} title="Your connections" returnTo={returnTo} />
          <ActiveContextsCard resource={resource} />
          <Card>
            <CardHeader>
              <CardTitle className="flex items-center gap-1.5">
                <span>Tools & policy</span>
                <InfoTip label="About tools & policy">
                  Pick a preset, tune annotation rules or wildcard patterns, or override individual tools.
                  {editable ? "" : " Only whoever manages this server changes its base policy."}
                </InfoTip>
              </CardTitle>
            </CardHeader>
            <CardContent>
              <ServerTools
                key={resource.updatedAt.epochMilliseconds}
                resource={resource}
                spec={spec}
                editable={editable}
              />
            </CardContent>
          </Card>
        </TabsContent>
        <TabsContent value="settings" className="grid gap-6">
          <OverviewTab key={resource.updatedAt.epochMilliseconds} resource={resource} spec={spec} editable={editable} />
          {editable ? (
            <AuthTab key={resource.updatedAt.epochMilliseconds} resource={resource} spec={spec} manages={manages} />
          ) : null}
          {teamMode || resource.ownerId === null ? (
            <Card>
              <CardHeader>
                <CardTitle className="flex items-center gap-1.5">
                  <span>Sharing & team access</span>
                  <InfoTip label="About sharing & team access">
                    Share this server with everyone or specific teams.
                  </InfoTip>
                </CardTitle>
              </CardHeader>
              <CardContent>
                <Sharing resource={resource} />
              </CardContent>
            </Card>
          ) : null}
        </TabsContent>
      </Tabs>
      <ConfirmDialog
        value={dialogs.value.delete === "server" && editable ? resource : undefined}
        onClose={dialogs.close}
        title={(shown) => `Delete ${shown.name}?`}
        description={() =>
          "Harnesses lose its tools, and everyone's connections to it are removed. This cannot be undone."
        }
        confirmLabel="Delete server"
        pendingLabel="Deleting…"
        errorTitle={(shown) => `Could not delete ${shown.name}`}
        onConfirm={(shown) => runtime.runPromise(Resources.remove(shown.id))}
        onDone={() =>
          void goTo({ to: "/servers", search: {} }).then(() =>
            Promise.all([
              queryClient.invalidateQueries({ queryKey: Api.keys.resources }),
              queryClient.invalidateQueries({ queryKey: Api.keys.selection }),
            ]),
          )
        }
      />
    </>
  );
}

const crumbs = [{ label: "MCP servers", link: { to: "/servers", search: {} } }] as const;

type QuickState = "on" | "request" | "off";
const actionOfState: Readonly<Record<QuickState, Rule.Action>> = { on: "add", request: "request", off: "remove" };

const ruleTargetsResource = (items: ReadonlyArray<Bundle.Item>, resourceId: Resource.ResourceId): boolean =>
  items.some((item) => Bundle.Item.guards.Resource(item) && item.resourceId === resourceId);

/** Shows where this server is enabled/offered/off and provides 1-click toggles for Global and each Named Context. */
function ActiveContextsCard({ resource }: { readonly resource: Resource.Resource }) {
  const names = useNames();
  const rulesQuery = useQuery(Api.rules);
  const allRules = (rulesQuery.data ?? []).filter((rule) => rule.enabled);
  const toggle = useMutation({
    mutationFn: ({
      contextId,
      state,
    }: {
      readonly contextId: NamedContext.ContextId | null;
      readonly state: QuickState;
    }) =>
      runtime.runPromise(
        Rules.setState({
          owner: Rule.Owner.cases.User.make({}),
          contextId,
          action: actionOfState[state],
          targets: [Bundle.Item.cases.Resource.make({ resourceId: resource.id })],
        }),
      ),
    meta: { error: { title: `Could not update ${resource.name}` }, invalidates: Api.ruleChanges },
  });

  const places: ReadonlyArray<{
    readonly key: string;
    readonly label: string;
    readonly contextId: NamedContext.ContextId | null;
    readonly icon: "global" | "context";
  }> = [
    { key: "global", label: "Global (everywhere)", contextId: null, icon: "global" },
    ...names.contexts.map((ctx) => ({
      key: ctx.id,
      label: ctx.name,
      contextId: ctx.id,
      icon: "context" as const,
    })),
  ];

  const directStateIn = (contextId: NamedContext.ContextId | null): QuickState | null => {
    const matching = allRules.filter(
      (rule) =>
        rule.contextId === contextId &&
        Rule.conditionCount(rule.when) === 0 &&
        (ruleTargetsResource(rule.on, resource.id) ||
          ruleTargetsResource(rule.offer, resource.id) ||
          ruleTargetsResource(rule.off, resource.id)),
    );
    if (matching.some((r) => ruleTargetsResource(r.off, resource.id))) {
      return "off";
    }
    if (matching.some((r) => ruleTargetsResource(r.offer, resource.id))) {
      return "request";
    }
    if (matching.some((r) => ruleTargetsResource(r.on, resource.id))) {
      return "on";
    }
    return null;
  };

  const mentioningRules = allRules.filter(
    (rule) =>
      ruleTargetsResource(rule.on, resource.id) ||
      ruleTargetsResource(rule.offer, resource.id) ||
      ruleTargetsResource(rule.off, resource.id),
  );

  return (
    <Card>
      <CardHeader>
        <CardTitle className="flex items-center gap-1.5">
          <span>Active in contexts</span>
          <InfoTip label="About active in contexts">
            Quickly turn this server on, on request, or off globally or in any named context.
          </InfoTip>
        </CardTitle>
        <CardAction>
          <Link to="/rules" search={{}} className={cn(buttonVariants({ variant: "outline", size: "sm" }))}>
            Manage rules
          </Link>
        </CardAction>
      </CardHeader>
      <CardContent className="grid gap-3">
        <div className="divide-y rounded-lg border">
          {places.map((place) => {
            const current = directStateIn(place.contextId);
            const pending = toggle.isPending && toggle.variables.contextId === place.contextId;
            return (
              <div key={place.key} className="flex flex-wrap items-center justify-between gap-2 px-3 py-2 text-sm">
                <span className="flex items-center gap-2 font-medium">
                  {place.icon === "global" ? (
                    <Globe className="size-4 text-muted-foreground" />
                  ) : (
                    <MapPin className="size-4 text-muted-foreground" />
                  )}
                  <span>{place.label}</span>
                </span>
                <ToggleGroup
                  size="sm"
                  variant="outline"
                  spacing={0}
                  aria-label={`${resource.name} in ${place.label}`}
                  value={current === null ? [] : [current]}
                  disabled={pending}
                  onValueChange={(next: Array<string>) => {
                    const [picked] = next;
                    if ((picked === "on" || picked === "request" || picked === "off") && picked !== current) {
                      toggle.mutate({ contextId: place.contextId, state: picked });
                    }
                  }}
                >
                  <ToggleGroupItem value="on" className="h-6 px-2 text-xs">
                    On
                  </ToggleGroupItem>
                  <ToggleGroupItem value="request" className="h-6 px-2 text-xs">
                    Ask
                  </ToggleGroupItem>
                  <ToggleGroupItem value="off" className="h-6 px-2 text-xs">
                    Off
                  </ToggleGroupItem>
                </ToggleGroup>
              </div>
            );
          })}
        </div>
        {mentioningRules.length === 0 ? null : (
          <p className="text-xs text-muted-foreground">
            Referenced by {mentioningRules.length} rule{mentioningRules.length === 1 ? "" : "s"}:{" "}
            {mentioningRules.map((r) => r.name).join(", ")}.
          </p>
        )}
      </CardContent>
    </Card>
  );
}

const isHttpUrl = Schema.is(Resource.HttpUrl);
const isTimeout = Schema.is(Resource.CallTimeoutSeconds);

const OverviewForm = formSchema(
  {
    name: Schema.String,
    description: Schema.String,
    url: Schema.String,
    timeout: Schema.String,
    labels: Schema.Array(Schema.String),
  },
  (value) => [
    [["name"], value.name.trim() !== "", "Give it a name"],
    [["url"], isHttpUrl(value.url.trim()), "Use an http:// or https:// URL"],
    [
      ["timeout"],
      value.timeout.trim() === "" || isTimeout(Number(value.timeout.trim())),
      "Whole seconds from 1 to 3600, or empty for the default",
    ],
  ],
);

function OverviewTab({
  resource,
  spec,
  editable,
}: {
  readonly resource: Resource.Resource;
  readonly spec: McpSpec;
  readonly editable: boolean;
}) {
  const resources = useQuery(Api.resources);
  const save = useMutation({
    meta: {
      error: { title: "Could not save the server" },
      invalidates: [Api.keys.resources, Api.keys.serverToolsOf(resource.id)],
    },
    mutationFn: (value: typeof OverviewForm.Type) => {
      const changedSpec = changeSpec(spec, { url: value.url.trim() });
      const timeout = value.timeout.trim();
      const { callTimeoutSeconds: _old, ...rest } = changedSpec;
      return runtime.runPromise(
        Resources.update(resource.id, {
          name: value.name.trim(),
          description: value.description.trim(),
          spec: Resource.ResourceSpec.cases.McpServer.make(
            timeout === "" ? rest : { ...rest, callTimeoutSeconds: Number(timeout) },
          ),
          labels: value.labels,
        }),
      );
    },
  });
  const form = useAppForm({
    defaultValues: {
      name: resource.name,
      description: resource.description,
      url: spec.url,
      timeout: spec.callTimeoutSeconds === undefined ? "" : String(spec.callTimeoutSeconds),
      labels: resource.labels,
    } satisfies typeof OverviewForm.Type,
    validators: { onChange: OverviewForm },
    onSubmit: ({ value }) =>
      save.mutateAsync(value).then(
        () => undefined,
        () => undefined,
      ),
  });
  return (
    <Card>
      <CardHeader>
        <CardTitle className="flex items-center gap-1.5">
          <span>Server settings</span>
          <InfoTip label="About server settings">
            ID <span className="font-mono">{resource.id}</span>: harnesses see its tools as{" "}
            <span className="font-mono">{resource.id}__tool</span>.
          </InfoTip>
        </CardTitle>
      </CardHeader>
      <CardContent>
        <form className="grid gap-4" noValidate onSubmit={submitHandler(form)}>
          <fieldset disabled={!editable} className="grid gap-4">
            <div className="grid gap-4 sm:grid-cols-2">
              <form.AppField name="name">{(field) => <field.TextField label="Name" maxLength={200} />}</form.AppField>
              <form.AppField name="url">
                {(field) => <field.TextField label="URL" inputClassName="font-mono" />}
              </form.AppField>
            </div>
            <form.AppField name="description">
              {(field) => <field.TextareaField label="Description" maxLength={2000} />}
            </form.AppField>
            <div className="grid gap-4 sm:grid-cols-2">
              <form.AppField name="timeout">
                {(field) => (
                  <field.TextField
                    label="Call timeout (seconds)"
                    inputMode="numeric"
                    placeholder={String(Resource.defaultCallTimeoutSeconds)}
                    description="How long one tool call may take before agx hub cancels it."
                  />
                )}
              </form.AppField>
            </div>
            <form.AppField name="labels">
              {(field) => (
                <field.TagsField suggestions={tagSuggestions(resources.data ?? [])} fixed={resource.autoLabels} />
              )}
            </form.AppField>
          </fieldset>
          {editable ? (
            <form.AppForm>
              <form.SubmitButton className="w-fit" pendingLabel="Saving…">
                Save
              </form.SubmitButton>
            </form.AppForm>
          ) : null}
        </form>
      </CardContent>
    </Card>
  );
}

const AuthForm = formSchema({ auth: AuthValues }, (value) => {
  const problem = authProblem(value.auth);
  return [[["auth"], problem === undefined, problem ?? ""]];
});

function AuthField({ manages }: { readonly manages: boolean }) {
  const field = useFieldContext<AuthValues>();
  const error = useFieldError(field);
  return (
    <AuthMethodsEditor
      values={field.state.value}
      onChange={(values) => field.handleChange(values)}
      manages={manages}
      error={error}
    />
  );
}

function AuthTab({
  resource,
  spec,
  manages,
}: {
  readonly resource: Resource.Resource;
  readonly spec: McpSpec;
  readonly manages: boolean;
}) {
  const initial = useMemo(() => authValuesOf(spec.auth), [spec.auth]);
  const save = useMutation({
    mutationFn: (values: AuthValues) =>
      runtime.runPromise(Servers.saveAuth(resource, authSpecOf(spec, values), clientSecretsOf(values))),
    meta: {
      error: { title: "Could not save how people get in" },
      invalidates: [Api.keys.resources, ...connectionChanges],
    },
  });
  const form = useAppForm({
    defaultValues: { auth: initial },
    validators: { onChange: AuthForm },
    onSubmit: ({ value }) =>
      save.mutateAsync(value.auth).then(
        () => undefined,
        () => undefined,
      ),
  });
  return (
    <Card>
      <CardHeader>
        <CardTitle className="flex items-center gap-1.5">
          <span>How people get in</span>
          <InfoTip label="About authentication methods">
            The ways agx hub may authenticate. It uses a person&apos;s own connection first, then a shared credential,
            then none.
          </InfoTip>
        </CardTitle>
      </CardHeader>
      <CardContent>
        <form className="grid gap-4" noValidate onSubmit={submitHandler(form)}>
          <form.AppField name="auth">{() => <AuthField manages={manages} />}</form.AppField>
          <form.AppForm>
            <form.SubmitButton className="w-fit" pendingLabel="Saving…">
              Save
            </form.SubmitButton>
          </form.AppForm>
        </form>
      </CardContent>
    </Card>
  );
}
