import * as Resource from "@agx-hub/domain/Resource";
import * as ServerProbe from "@agx-hub/domain/ServerProbe";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { createFileRoute, Link, useNavigate, useRouter } from "@tanstack/react-router";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import {
  ArrowLeft,
  ArrowRight,
  Check,
  ChevronDown,
  CircleAlert,
  CircleCheck,
  Globe,
  KeyRound,
  Loader2,
  LogIn,
  PartyPopper,
  Search,
  ShieldQuestion,
} from "lucide-react";
import { useId, useMemo, useState } from "react";
import type { ReactNode } from "react";
import * as Api from "#/api/Api.ts";
import { useManages } from "#/components/config.tsx";
import { LoadAlert } from "#/components/errors.tsx";
import {
  FieldFrame,
  formSchema,
  showOnField,
  submitHandler,
  useAppForm,
  useFieldContext,
  useFieldError,
} from "#/components/form.tsx";
import { HarnessSetup } from "#/components/harness-setup.tsx";
import { Loading, PageHeader, pageTitle } from "#/components/page.tsx";
import { AuthMethodsEditor, authProblem, AuthValues, authValuesOf, saveAuth } from "#/components/server-auth.tsx";
import { connectionChanges } from "#/components/oauth-connect.tsx";
import { AddConnectionButton, ServerConnect } from "#/components/server-connect.tsx";

import { ServerTools } from "#/components/server-tools.tsx";
import { ShareForm, sharingChanges } from "#/components/sharing.tsx";
import { tagSuggestions } from "#/components/tags.tsx";
import { Alert, AlertDescription, AlertTitle } from "#/components/ui/alert.tsx";
import { Badge } from "#/components/ui/badge.tsx";
import { Button, buttonVariants } from "#/components/ui/button.tsx";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "#/components/ui/card.tsx";
import { Input } from "#/components/ui/input.tsx";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "#/components/ui/collapsible.tsx";
import { keepForMe, TurnOnSearch } from "#/components/turn-on.ts";
import { cn } from "#/lib/utils.ts";

const Step = Schema.Literals(["server", "auth", "connect", "finish", "done"]);
type Step = typeof Step.Type;

const NewServerSearch = Schema.Struct({
  /** The step shown; the unfinished server it works on is `id`, made by the first step. */
  step: Schema.optional(Step),
  id: Schema.optional(Schema.String),
  /** Set when an OAuth sign-in comes back here. */
  ...TurnOnSearch.fields,
});

export const Route = createFileRoute("/servers/new")({
  head: () => ({ meta: [{ title: pageTitle("Add an MCP server") }] }),
  validateSearch: Schema.toStandardSchemaV1(NewServerSearch),
  component: NewServer,
});

type McpSpec = typeof Resource.ResourceSpec.cases.McpServer.Type;

const steps: ReadonlyArray<{ readonly step: Exclude<Step, "done">; readonly label: string }> = [
  { step: "server", label: "Server" },
  { step: "auth", label: "Sign-in" },
  { step: "connect", label: "Connect & tools" },
  { step: "finish", label: "Finish" },
];

function Stepper({ current }: { readonly current: Step }) {
  const index = current === "done" ? steps.length : steps.findIndex((entry) => entry.step === current);
  return (
    <ol className="mb-6 flex flex-wrap items-center gap-x-2 gap-y-2 text-sm" aria-label="Steps">
      {steps.map((entry, position) => (
        <li key={entry.step} className="flex items-center gap-2">
          <span
            className={cn(
              "flex size-6 items-center justify-center rounded-full border text-xs font-medium",
              position < index && "border-primary bg-primary text-primary-foreground",
              position === index && "border-primary text-foreground",
              position > index && "text-muted-foreground",
            )}
            aria-current={position === index ? "step" : undefined}
          >
            {position < index ? <Check className="size-3.5" /> : position + 1}
          </span>
          <span className={position === index ? "font-medium" : "text-muted-foreground"}>{entry.label}</span>
          {position < steps.length - 1 ? <span className="mx-1 h-px w-6 bg-border max-sm:hidden" /> : null}
        </li>
      ))}
    </ol>
  );
}

function NewServer() {
  const search = Route.useSearch();
  const step = search.step ?? (search.id === undefined ? "server" : "auth");
  const resources = useQuery(Api.resources);
  const draft = resources.data?.find((resource) => resource.id === search.id);
  const spec = draft !== undefined && Resource.ResourceSpec.guards.McpServer(draft.spec) ? draft.spec : undefined;

  return (
    <>
      <PageHeader
        title="Add an MCP server"
        description="Paste its URL; agx hub checks it, helps you sign in and shows its tools before anyone gets it."
        crumbs={[{ label: "MCP servers", link: { to: "/servers", search: {} } }]}
      />
      <Stepper current={step} />
      {step === "server" ? (
        <ServerStep draft={draft} spec={spec} />
      ) : search.id === undefined ? (
        <ServerStep draft={undefined} spec={undefined} />
      ) : draft === undefined || spec === undefined ? (
        resources.isPending ? (
          <Loading />
        ) : (
          <LoadAlert query={resources} what="the server" />
        )
      ) : step === "auth" ? (
        <AuthStep resource={draft} spec={spec} />
      ) : step === "connect" ? (
        <ConnectStep resource={draft} spec={spec} />
      ) : step === "finish" ? (
        <FinishStep resource={draft} />
      ) : (
        <DoneStep resource={draft} />
      )}
    </>
  );
}

function StepCard({
  title,
  description,
  children,
  footer,
}: {
  readonly title: string;
  readonly description: ReactNode;
  readonly children: ReactNode;
  readonly footer: ReactNode;
}) {
  return (
    <Card>
      <CardHeader>
        <CardTitle>{title}</CardTitle>
        <CardDescription>{description}</CardDescription>
      </CardHeader>
      <CardContent className="grid gap-5">{children}</CardContent>
      <div className="flex flex-wrap items-center justify-between gap-2 border-t px-6 pt-4">{footer}</div>
    </Card>
  );
}

function Finding({
  ok,
  icon,
  children,
}: {
  readonly ok: boolean | null;
  readonly icon: ReactNode;
  readonly children: ReactNode;
}) {
  return (
    <li className="flex items-start gap-2 text-sm">
      <span
        className={cn(
          "mt-0.5 [&_svg]:size-4",
          ok === true && "text-emerald-600 dark:text-emerald-400",
          ok === false && "text-amber-600 dark:text-amber-400",
          ok === null && "text-muted-foreground",
        )}
      >
        {icon}
      </span>
      <span>{children}</span>
    </li>
  );
}

/** What the probe found, as a short list. */
function ProbeFindings({ probe }: { readonly probe: ServerProbe.ProbeResult }) {
  return (
    <ul className="grid gap-2 rounded-lg border bg-muted/30 p-3">
      <Finding ok={probe.reachable} icon={probe.reachable ? <CircleCheck /> : <CircleAlert />}>
        {probe.reachable ? "It answers." : (probe.error ?? "It does not answer.")}
      </Finding>
      {probe.reachable ? (
        <Finding ok={probe.mcp} icon={probe.mcp ? <CircleCheck /> : <CircleAlert />}>
          {probe.mcp
            ? probe.server === null
              ? "It is an MCP server."
              : `It is an MCP server: ${probe.server.title ?? probe.server.name}${probe.server.version === null ? "" : ` ${probe.server.version}`}.`
            : (probe.error ?? "It does not answer like an MCP server.")}
        </Finding>
      ) : null}
      {probe.mcp ? (
        <Finding ok={null} icon={probe.requiresAuth ? <LogIn /> : <Globe />}>
          {probe.requiresAuth
            ? probe.oauth === null
              ? "It wants a credential; it does not say how, so it likely takes a token."
              : `It wants you to sign in, at ${probe.oauth.issuer}${probe.oauth.dynamicRegistration ? "; agx hub can register itself there" : "; you will need a client ID"}.`
            : "It lets agx hub in without signing in."}
        </Finding>
      ) : null}
      {probe.oauth !== null && probe.oauth.scopes.length > 0 ? (
        <Finding ok={null} icon={<KeyRound />}>
          Scopes it offers: <span className="font-mono text-xs">{probe.oauth.scopes.join(" ")}</span>
        </Finding>
      ) : null}
    </ul>
  );
}

const isHttpUrl = Schema.is(Resource.HttpUrl);
const isSlug = Schema.is(Resource.Slug);

const ServerForm = formSchema(
  {
    url: Schema.String,
    name: Schema.String,
    id: Schema.String,
    tags: Schema.Array(Schema.String),
  },
  (value) => [
    [["url"], isHttpUrl(value.url.trim()), "Paste the server's http:// or https:// URL"],
    [["name"], value.name.trim() !== "", "Give it a name"],
    [["id"], isSlug(value.id), "Use 1 to 63 lowercase letters, digits and dashes, starting with a letter or digit"],
  ],
);

function UrlField({ onCheck, checking }: { readonly onCheck: () => void; readonly checking: boolean }) {
  const field = useFieldContext<string>();
  const error = useFieldError(field);
  const id = useId();
  return (
    <FieldFrame
      id={id}
      label="Server URL"
      error={error}
      description={
        <>
          Streamable HTTP servers only. Many end in <span className="font-mono">/mcp</span>.
        </>
      }
    >
      <div className="flex flex-col gap-2 sm:flex-row">
        <Input
          id={id}
          className="h-9 min-w-0 flex-1 font-mono"
          placeholder="https://mcp.example.com/mcp"
          autoFocus
          aria-invalid={error !== undefined}
          aria-describedby={error === undefined ? undefined : `${id}-error`}
          value={field.state.value}
          onBlur={field.handleBlur}
          onChange={(event) => field.handleChange(event.target.value.trim())}
          onKeyDown={(event) => {
            if (event.key === "Enter") {
              event.preventDefault();
              onCheck();
            }
          }}
        />
        <Button type="button" variant="outline" disabled={checking} onClick={onCheck}>
          {checking ? <Loader2 className="animate-spin" /> : <Search />}
          {checking ? "Checking…" : "Check"}
        </Button>
      </div>
    </FieldFrame>
  );
}

/** The first step: the URL, checked, then a name and ID; continuing saves an unfinished server only you see. */
function ServerStep({
  draft,
  spec,
}: {
  readonly draft: Resource.Resource | undefined;
  readonly spec: McpSpec | undefined;
}) {
  const { setup } = Route.useSearch();
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const resources = useQuery(Api.resources);
  const [checked, setChecked] = useState(spec?.url ?? "");
  const probe = useQuery({ ...Api.probe(checked), enabled: isHttpUrl(checked) });
  const takenIds = useMemo(
    () =>
      new Set((resources.data ?? []).filter((resource) => resource.id !== draft?.id).map((resource) => resource.id)),
    [resources.data, draft?.id],
  );
  const save = useMutation({
    mutationFn: (value: typeof ServerForm.Type) => {
      const base = { url: value.url.trim(), policy: Resource.defaultPolicy };
      return Api.run((api) =>
        Effect.gen(function* () {
          if (draft === undefined || spec === undefined) {
            const created = yield* api.resources.create({
              payload: {
                id: Resource.ResourceId.make(value.id),
                name: value.name.trim(),
                description: probe.data?.server?.instructions?.slice(0, 2000).split("\n")[0] ?? "",
                spec: Resource.ResourceSpec.cases.McpServer.make({
                  ...base,
                  auth: ServerProbe.suggestedAuth(probe.data ?? null),
                }),
                tags: value.tags,
                personal: true,
                draft: true,
              },
            });
            return created.id;
          }
          const updated = yield* api.resources.update({
            params: { resourceId: draft.id },
            payload: {
              name: value.name.trim(),
              description: draft.description,
              spec: Resource.ResourceSpec.cases.McpServer.make({ ...base, auth: spec.auth, policy: spec.policy }),
              tags: value.tags,
            },
          });
          return updated.id;
        }),
      );
    },
    // Going back to change the URL may list other tools.
    meta: {
      error: { title: "Could not save the server", fields: { ResourceIdTaken: "id" } },
      invalidates: [Api.keys.resources, Api.keys.serverTools],
    },
    onSuccess: (savedId) => navigate({ to: "/servers/new", search: { step: "auth", id: savedId, setup } }),
  });
  const form = useAppForm({
    defaultValues: {
      url: spec?.url ?? "",
      name: draft?.name ?? "",
      id: draft?.id ?? "",
      tags: draft?.tags ?? [],
    } satisfies typeof ServerForm.Type,
    validators: { onChange: ServerForm },
    onSubmit: ({ value, formApi }) =>
      save.mutateAsync(value).then(() => undefined, showOnField(formApi, { ResourceIdTaken: "id" })),
  });
  const check = () => {
    const url = form.getFieldValue("url").trim();
    if (!isHttpUrl(url)) {
      void form.validateField("url", "change");
      // Checking counts as touching it: the field says what is wrong even when nothing was typed.
      form.setFieldMeta("url", (meta) => ({ ...meta, isBlurred: true, isDirty: true }));
      return;
    }
    setChecked(url);
    void queryClient.fetchQuery(Api.probe(url)).then((found) => {
      if (form.getFieldMeta("name")?.isDirty !== true || form.getFieldValue("name") === "") {
        form.setFieldValue("name", found.suggestedName, { dontUpdateMeta: true });
      }
    });
  };
  const checkedNow = checked !== "" && form.getFieldValue("url") === checked;

  return (
    <form noValidate onSubmit={submitHandler(form)}>
      <StepCard
        title="Which server?"
        description="agx hub checks whether it answers, speaks MCP and wants you to sign in."
        footer={
          <>
            <Link to="/servers" search={{}} className={cn(buttonVariants({ variant: "ghost" }))}>
              Cancel
            </Link>
            <form.AppForm>
              <form.SubmitButton pendingLabel="Saving…" disabled={probe.isFetching}>
                Continue
                <ArrowRight />
              </form.SubmitButton>
            </form.AppForm>
          </>
        }
      >
        <form.AppField name="url">{() => <UrlField onCheck={check} checking={probe.isFetching} />}</form.AppField>
        {probe.isFetching ? <Loading label="Checking the server…" /> : null}
        <LoadAlert query={probe} what="what the server says" />
        {probe.data !== undefined && checkedNow ? <ProbeFindings probe={probe.data} /> : null}
        {probe.data !== undefined && checkedNow && !probe.data.mcp ? (
          <Alert>
            <ShieldQuestion />
            <AlertTitle>Not confirmed as an MCP server</AlertTitle>
            <AlertDescription>
              You can still go on, for example if it only answers from agx hub&apos;s network.
            </AlertDescription>
          </Alert>
        ) : null}
        <div className="grid gap-4 sm:grid-cols-2">
          <form.AppField name="name">{(field) => <field.TextField label="Name" maxLength={200} />}</form.AppField>
          <form.Subscribe selector={(state) => state.values.name}>
            {(name) => (
              <form.AppField name="id">
                {(field) => (
                  <field.SlugField
                    from={name}
                    taken={takenIds}
                    saved={draft !== undefined}
                    description={
                      draft === undefined
                        ? "Harnesses see it in tool names. Made from the name; unlock to choose your own."
                        : undefined
                    }
                  />
                )}
              </form.AppField>
            )}
          </form.Subscribe>
        </div>

        <form.AppField name="tags">
          {(field) => <field.TagsField suggestions={tagSuggestions(resources.data ?? [])} />}
        </form.AppField>
      </StepCard>
    </form>
  );
}

const AuthForm = formSchema({ auth: AuthValues }, (value) => {
  const problem = authProblem(value.auth);
  return [[["auth"], problem === undefined, problem ?? ""]];
});

function AuthField({ manages, probe }: { readonly manages: boolean; readonly probe: ServerProbe.ProbeResult | null }) {
  const field = useFieldContext<AuthValues>();
  const error = useFieldError(field);
  return (
    <AuthMethodsEditor
      values={field.state.value}
      onChange={(values) => field.handleChange(values)}
      manages={manages}
      probe={probe}
      error={error}
    />
  );
}

function AuthStep({ resource, spec }: { readonly resource: Resource.Resource; readonly spec: McpSpec }) {
  const { setup } = Route.useSearch();
  const navigate = useNavigate();
  const manages = useManages();
  const probe = useQuery(Api.probe(spec.url));
  const save = useMutation({
    mutationFn: (values: AuthValues) => saveAuth(resource, spec, values),
    // Other ways in reach the server differently: other connections, other tools.
    meta: {
      error: { title: "Could not save how people get in" },
      invalidates: [Api.keys.resources, ...connectionChanges],
    },
    onSuccess: () => navigate({ to: "/servers/new", search: { step: "connect", id: resource.id, setup } }),
  });
  const form = useAppForm({
    defaultValues: { auth: authValuesOf(spec.auth) },
    validators: { onChange: AuthForm },
    onSubmit: ({ value }) =>
      save.mutateAsync(value.auth).then(
        () => undefined,
        () => undefined,
      ),
  });
  return (
    <form noValidate onSubmit={submitHandler(form)}>
      <StepCard
        title="How do people get in?"
        description="Pick every way that should work. agx hub tries your own connection first, then a shared credential, then none."
        footer={
          <>
            <Link
              to="/servers/new"
              search={{ step: "server", id: resource.id, setup }}
              className={cn(buttonVariants({ variant: "ghost" }))}
            >
              <ArrowLeft />
              Back
            </Link>
            <form.AppForm>
              <form.SubmitButton pendingLabel="Saving…">
                Continue
                <ArrowRight />
              </form.SubmitButton>
            </form.AppForm>
          </>
        }
      >
        {probe.data === undefined ? null : <ProbeFindings probe={probe.data} />}
        <form.AppField name="auth">{() => <AuthField manages={manages} probe={probe.data ?? null} />}</form.AppField>
      </StepCard>
    </form>
  );
}

function ConnectStep({ resource, spec }: { readonly resource: Resource.Resource; readonly spec: McpSpec }) {
  const [adding, setAdding] = useState(false);
  const { setup } = Route.useSearch();
  const router = useRouter();
  const returnTo = router.buildLocation({
    to: "/servers/new",
    search: { step: "connect", id: resource.id, setup },
  }).href;
  return (
    <StepCard
      title="Connect and check its tools"
      description="Sign in or enter your token now; the tools load right away, and you choose which ones need your approval."
      footer={
        <>
          <Link
            to="/servers/new"
            search={{ step: "auth", id: resource.id, setup }}
            className={cn(buttonVariants({ variant: "ghost" }))}
          >
            <ArrowLeft />
            Back
          </Link>
          <Link to="/servers/new" search={{ step: "finish", id: resource.id, setup }} className={cn(buttonVariants())}>
            Continue
            <ArrowRight />
          </Link>
        </>
      }
    >
      <section className="grid gap-3">
        <div className="flex items-center justify-between gap-2">
          <h3 className="text-sm font-medium">Your connections</h3>
          <AddConnectionButton resourceId={resource.id} adding={adding} onAdd={() => setAdding(true)} />
        </div>
        <ServerConnect
          resourceId={resource.id}
          returnTo={returnTo}
          emptyHint="Nothing to connect: agx hub reaches it without your own account."
          adding={adding}
          onAddingChange={setAdding}
        />
      </section>
      <section className="grid gap-3 border-t pt-5">
        <h3 className="text-sm font-medium">Tools</h3>
        <ServerTools resource={resource} spec={spec} editable />
      </section>
    </StepCard>
  );
}

function FinishStep({ resource }: { readonly resource: Resource.Resource }) {
  const { setup } = Route.useSearch();
  const navigate = useNavigate();
  const manages = useManages();
  const [open, setOpen] = useState(false);
  const done = () => navigate({ to: "/servers/new", search: { step: "done", id: resource.id, setup } });
  const keep = useMutation({
    mutationFn: () =>
      Api.run((api) => api.resources.share({ params: { resourceId: resource.id }, payload: keepForMe(setup?.when) })),
    meta: { error: { title: "Could not finish" }, invalidates: sharingChanges },
    onSuccess: done,
  });
  return (
    <StepCard
      title="Turn it on"
      description="It goes into your setup: every harness you connect gets its tools."
      footer={
        <>
          <Link
            to="/servers/new"
            search={{ step: "connect", id: resource.id, setup }}
            className={cn(buttonVariants({ variant: "ghost" }))}
          >
            <ArrowLeft />
            Back
          </Link>
          <Button disabled={keep.isPending} onClick={() => keep.mutate()}>
            {keep.isPending ? "Finishing…" : "Finish: turn it on for me"}
            <Check />
          </Button>
        </>
      }
    >
      <div className="flex items-start gap-3 rounded-lg border p-3">
        <Badge>Recommended</Badge>
        <p className="text-sm">
          <span className="font-medium">Just me.</span>{" "}
          <span className="text-muted-foreground">
            Only you get it. You can turn it off per client or project on My setup, and share it later.
          </span>
        </p>
      </div>
      {manages ? (
        <Collapsible open={open} onOpenChange={setOpen} className="grid gap-3">
          <CollapsibleTrigger render={<Button variant="ghost" className="w-fit px-0 hover:bg-transparent" />}>
            Or share it with a team or everyone instead
            <ChevronDown className={open ? "rotate-180 transition-transform" : "transition-transform"} />
          </CollapsibleTrigger>
          <CollapsibleContent className="rounded-lg border p-3">
            <ShareForm resource={resource} compact onShared={() => void done()} />
          </CollapsibleContent>
        </Collapsible>
      ) : null}
    </StepCard>
  );
}

function DoneStep({ resource }: { readonly resource: Resource.Resource }) {
  const { setup } = Route.useSearch();
  return (
    <Card>
      <CardHeader>
        <CardTitle className="flex items-center gap-2">
          <PartyPopper className="size-5" /> {resource.name} is ready
        </CardTitle>
        <CardDescription>
          Harnesses connected to agx hub get its tools now. Not connected one yet? Add agx hub to it:
        </CardDescription>
      </CardHeader>
      <CardContent className="grid gap-5">
        <HarnessSetup />
        <div className="flex flex-wrap gap-2 border-t pt-4">
          <Link to="/setup" search={setup?.page ?? {}} className={cn(buttonVariants())}>
            Check My setup
          </Link>
          <Link
            to="/servers/$resourceId"
            params={{ resourceId: resource.id }}
            search={{}}
            className={cn(buttonVariants({ variant: "outline" }))}
          >
            Open {resource.name}
          </Link>
          <Link to="/servers/new" search={{}} className={cn(buttonVariants({ variant: "ghost" }))}>
            Add another server
          </Link>
        </div>
      </CardContent>
    </Card>
  );
}
