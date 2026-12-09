import * as Resource from "@agx-hub/domain/Resource";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { createFileRoute, useNavigate, useRouter } from "@tanstack/react-router";
import * as Schema from "effect/Schema";
import { Trash2 } from "lucide-react";
import { useMemo } from "react";
import * as Api from "#/api/Api.ts";
import * as Resources from "#/api/Resources.ts";
import { runtime } from "#/api/runtime.ts";
import * as Servers from "#/api/Servers.ts";
import { useManages } from "#/components/config.tsx";
import { ConfirmDialog } from "#/components/confirm.tsx";
import { ErrorAlert, LoadAlert } from "#/components/errors.tsx";
import { formSchema, submitHandler, useAppForm, useFieldContext, useFieldError } from "#/components/form.tsx";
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
import { Button } from "#/components/ui/button.tsx";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "#/components/ui/card.tsx";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "#/components/ui/tabs.tsx";
import { hostOf } from "#/components/server-labels.ts";
import { RuleSearch } from "#/components/rules.tsx";

const ServerTab = Schema.Literals(["overview", "auth", "tools", "sharing"]);
type ServerTab = typeof ServerTab.Type;

const ServerDialogs = Schema.Struct({ delete: Schema.optional(Schema.Literal("server")) });

const ServerSearch = Schema.Struct({
  tab: Schema.optional(ServerTab),
  ...ServerDialogs.fields,
  /** The rule dialog of the Sharing tab's assignments. */
  ...RuleSearch.fields,
  /** Set when an OAuth sign-in comes back here. */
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
  const resource = resources.data?.find((candidate) => candidate.id === resourceId);
  const spec =
    resource !== undefined && Resource.ResourceSpec.guards.McpServer(resource.spec) ? resource.spec : undefined;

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
  const tab = search.tab ?? "overview";
  const setTab = (next: ServerTab) => void navigate({ search: (prev) => ({ ...prev, tab: next }), replace: true });
  const returnTo = router.buildLocation({
    to: "/servers/$resourceId",
    params: { resourceId: resource.id },
    search: { tab: "auth" },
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
      <Tabs
        value={tab}
        onValueChange={(value) => setTab(ServerTab.literals.find((entry) => entry === value) ?? "overview")}
      >
        <TabsList className="mb-4 w-full justify-start overflow-x-auto sm:w-fit">
          <TabsTrigger value="overview" className="px-3">
            Overview
          </TabsTrigger>
          <TabsTrigger value="auth" className="px-3">
            Sign-in & connections
          </TabsTrigger>
          <TabsTrigger value="tools" className="px-3">
            Tools & policy
          </TabsTrigger>
          <TabsTrigger value="sharing" className="px-3">
            Sharing
          </TabsTrigger>
        </TabsList>
        <TabsContent value="overview">
          <OverviewTab key={resource.updatedAt.epochMilliseconds} resource={resource} spec={spec} editable={editable} />
        </TabsContent>
        <TabsContent value="auth" className="grid gap-6">
          <YourConnections resource={resource} returnTo={returnTo} />
          {editable ? (
            <AuthTab key={resource.updatedAt.epochMilliseconds} resource={resource} spec={spec} manages={manages} />
          ) : null}
        </TabsContent>
        <TabsContent value="tools">
          <Card>
            <CardHeader>
              <CardTitle>Tools & policy</CardTitle>
              <CardDescription>
                Allow a tool, ask before each call, or hide it from harnesses.
                {editable ? "" : " Only whoever manages this server changes the policy."}
              </CardDescription>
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
        <TabsContent value="sharing">
          <Card>
            <CardContent>
              <Sharing resource={resource} />
            </CardContent>
          </Card>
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
        // Away first: refreshing the resources while its page is open would show it missing.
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

function YourConnections({ resource, returnTo }: { readonly resource: Resource.Resource; readonly returnTo: string }) {
  return <ServerConnectionsCard resourceId={resource.id} title="Your connections" returnTo={returnTo} />;
}

const isHttpUrl = Schema.is(Resource.HttpUrl);
const isTimeout = Schema.is(Resource.CallTimeoutSeconds);

const OverviewForm = formSchema(
  {
    name: Schema.String,
    description: Schema.String,
    url: Schema.String,
    timeout: Schema.String,
    tags: Schema.Array(Schema.String),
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
    // A new URL may list other tools.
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
          tags: value.tags,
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
      tags: resource.tags,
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
        <CardTitle>Overview</CardTitle>
        <CardDescription>
          ID <span className="font-mono">{resource.id}</span>: harnesses see its tools as{" "}
          <span className="font-mono">{resource.id}__tool</span>.
        </CardDescription>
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
            <form.AppField name="tags">
              {(field) => (
                <field.TagsField suggestions={tagSuggestions(resources.data ?? [])} fixed={resource.autoTags} />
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
    // Other ways in reach the server differently: other connections, other tools.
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
        <CardTitle>How people get in</CardTitle>
        <CardDescription>
          The ways agx hub may authenticate. It uses a person&apos;s own connection first, then a shared credential,
          then none.
        </CardDescription>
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
