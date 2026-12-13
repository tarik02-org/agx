/**
 * Fills a running agx hub with demo data (`pnpm --filter @agx-hub/server seed`): members invited and signed in, two
 * teams, tagged clients and an API token, MCP servers (the demo server of `demo-mcp-server.ts`), a shared
 * credential, a member's personal server, instructions, a prompt, bundles, rules of every owner and condition, a skill
 * source with a few skills, and some tool calls through the MCP endpoint so the audit log and approvals have entries.
 *
 * It talks to agx hub over HTTP like a browser and a harness would, and signs people in through the mock OpenID
 * Connect provider of `compose.yaml` (any address, the claims posted to its login form). It expects an organization
 * without resources and stops otherwise.
 *
 * Settings, from the environment (`.env` at the repository root is read):
 *
 * - `AGX_HUB_SEED_URL`: where agx hub is reached, default `AGX_HUB_PUBLIC_URL`;
 * - `AGX_HUB_SEED_PROVIDER`: the mock provider's ID in `AGX_HUB_OIDC_PROVIDERS`, default `mock`;
 * - `AGX_HUB_BOOTSTRAP_EMAIL`: the owner to sign in as, default `owner@example.com`;
 * - `AGX_HUB_DEMO_MCP_URL`: where agx hub reaches the demo MCP server, default `http://127.0.0.1:4390`;
 * - `AGX_HUB_DEMO_OPS_TOKEN`: the demo ops server's token, default `demo-ops-token`.
 */
import * as HubApi from "@agx-hub/domain/HubApi";
import * as Bundle from "@agx-hub/domain/Bundle";
import * as Credential from "@agx-hub/domain/Credential";
import * as Resource from "@agx-hub/domain/Resource";
import * as Rule from "@agx-hub/domain/Rule";
import * as Skill from "@agx-hub/domain/Skill";
import type * as Organization from "@agx-hub/domain/Organization";
import type * as Session from "@agx-hub/domain/Session";
import { makeMcpClient } from "@agx-hub/mcp/McpClientLive";
import { McpHttp } from "@agx-hub/mcp/McpHttp";
import { McpHttpLive } from "@agx-hub/mcp/McpHttpLive";
import type * as McpSchema from "@agx-hub/mcp/McpSchema";
import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as Arr from "effect/Array";
import * as Config from "effect/Config";
import type * as Cookies from "effect/http/Cookies";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as HttpApiClient from "effect/http-api/HttpApiClient";

/** A step of the seed failed; `step` says which. */
class SeedFailed extends Schema.TaggedError<SeedFailed>()("SeedFailed", {
  step: Schema.String,
  cause: Schema.optional(Schema.Defect()),
}) {
  override get message(): string {
    return `Seeding failed at: ${this.step}`;
  }
}

const step =
  (name: string) =>
  <A, E, R>(effect: Effect.Effect<A, E, R>): Effect.Effect<A, SeedFailed, R> =>
    effect.pipe(
      Effect.mapError((cause) => new SeedFailed({ step: name, cause })),
      Effect.tap(() => Effect.logInfo(name)),
    );

const settings = Config.all({
  publicUrl: Config.String("AGX_HUB_PUBLIC_URL").pipe(Config.withDefault("http://localhost:4380")),
  url: Config.option(Config.String("AGX_HUB_SEED_URL")),
  provider: Config.String("AGX_HUB_SEED_PROVIDER").pipe(Config.withDefault("mock")),
  ownerEmail: Config.String("AGX_HUB_BOOTSTRAP_EMAIL").pipe(Config.withDefault("owner@example.com")),
  demoMcpUrl: Config.String("AGX_HUB_DEMO_MCP_URL").pipe(Config.withDefault("http://127.0.0.1:4390")),
  opsToken: Config.String("AGX_HUB_DEMO_OPS_TOKEN").pipe(Config.withDefault("demo-ops-token")),
});

interface Person {
  readonly email: string;
  readonly name: string;
}

const SocialSignIn = Schema.Struct({ url: Schema.String });
const decodeSocialSignIn = HttpClientResponse.schemaBodyJson(SocialSignIn);

/** What the mock provider puts in the ID token: its login form takes them as JSON. */
const encodeClaims = Schema.encodeEffect(
  Schema.fromJsonString(Schema.Struct({ email: Schema.String, email_verified: Schema.Boolean, name: Schema.String })),
);

/**
 * Signs `person` in through the mock provider and answers an API client with their session: agx hub starts the
 * sign-in, the mock's login form is posted with the person's claims, and agx hub's callback sets the session cookie.
 * Redirects are not followed (see `layer`), so each hop's cookies land in the jar.
 */
const signIn = Effect.fn("seed.signIn")(function* (baseUrl: string, provider: string, person: Person) {
  const jar = yield* Ref.make<ReadonlyArray<Cookies.Cookie>>([]);
  const client = (yield* HttpClient.HttpClient).pipe(
    // Better Auth accepts state-changing requests from its own origin only, as a browser would send them.
    HttpClient.mapRequest(HttpClientRequest.setHeader("origin", new URL(baseUrl).origin)),
    HttpClient.withCookiesRef(jar),
    // Better Auth rate-limits sign-ins in production (`NODE_ENV=production`, as in the image); wait and retry.
    HttpClient.retryTransient({ retryOn: "response-only", schedule: Schedule.spaced("3 seconds"), times: 20 }),
  );
  const locationOf = (response: HttpClientResponse.HttpClientResponse) =>
    Effect.fromOption(Option.fromNullishOr(response.headers["location"])).pipe(
      Effect.mapError(() => new SeedFailed({ step: `sign in ${person.email}: no redirect (${response.status})` })),
    );

  const started = yield* client
    .execute(
      HttpClientRequest.post(`${baseUrl}/api/auth/sign-in/social`).pipe(
        HttpClientRequest.bodyJsonUnsafe({ provider, callbackURL: "/" }),
      ),
    )
    .pipe(Effect.flatMap(decodeSocialSignIn));
  const claims = yield* encodeClaims({ email: person.email, email_verified: true, name: person.name });
  const authorized = yield* client.execute(
    HttpClientRequest.post(started.url).pipe(HttpClientRequest.bodyUrlParams({ username: person.email, claims })),
  );
  const callback = yield* locationOf(authorized);
  yield* client.execute(HttpClientRequest.get(callback)).pipe(
    Effect.flatMap(
      HttpClientResponse.matchStatus({
        // The callback sets the session cookie and redirects home.
        302: () => Effect.void,
        orElse: (response) =>
          Effect.fail(new SeedFailed({ step: `sign in ${person.email}: agx hub answered ${response.status}` })),
      }),
    ),
  );
  return yield* HttpApiClient.make(HubApi.HubApi, { baseUrl, transformClient: () => client });
});

const mcpServer = (spec: Omit<typeof Resource.ResourceSpec.cases.McpServer.Type, "_tag">) =>
  Resource.ResourceSpec.cases.McpServer.make(spec);

const { Owner } = Rule;
const rule = (
  owner: Rule.Owner,
  action: Rule.Action,
  target: Bundle.Item | readonly [Bundle.Item, ...Array<Bundle.Item>],
  mode: Rule.CascadeMode = "default",
  when: Rule.Conditions = {},
  name = "Seed rule",
): Rule.CreateRule => ({ name, owner, when, [Rule.listOf[action]]: "_tag" in target ? [target] : target, mode });
const me = Owner.cases.User.make({});
const resourceItem = (id: string) => Bundle.Item.cases.Resource.make({ resourceId: Resource.ResourceId.make(id) });
const bundleItem = (id: string) => Bundle.Item.cases.Bundle.make({ bundleId: Bundle.BundleId.make(id) });

const handbook = `# Acme engineering handbook

- Work on a branch and open a pull request; \`main\` is protected.
- Run \`pnpm check\` before you push. CI runs the same gate.
- Write commit messages in the conventional style: \`feat: add billing export\`.
- Ask in #platform before you add a dependency.
- Production changes go through the Ops tools, never by hand.
`;

const onCall = `# Platform on-call

The current rotation is in PagerDuty. Before restarting a service, check its deployments with \`list_deployments\` and
post in #incidents. Never restart the \`api\` and \`worker\` services at the same time.
`;

const reviewTemplate = `Review the pull request {{url}}.

Focus on {{focus}}. Check the change against the team handbook, point out missing tests, and end with a short
summary: approve, approve with comments, or request changes.`;

const program = Effect.gen(function* () {
  const config = yield* settings;
  const baseUrl = Option.getOrElse(config.url, () => config.publicUrl).replace(/\/$/, "");
  const owner = yield* signIn(baseUrl, config.provider, { email: config.ownerEmail, name: "Olivia Owner" }).pipe(
    step(`sign in as ${config.ownerEmail}`),
  );

  const existing = yield* owner.resources.list().pipe(step("look at the organization"));
  if (existing.length > 0) {
    return yield* Effect.logWarning("The organization already has resources; nothing seeded");
  }

  // Members: three invited people sign in and accept; one invitation stays pending.
  const people: ReadonlyArray<Person & { readonly role: Session.Role }> = [
    { email: "alice@example.com", name: "Alice Admin", role: "admin" },
    { email: "bob@example.com", name: "Bob Builder", role: "member" },
    { email: "carol@example.com", name: "Carol Frontend", role: "member" },
  ];
  const clients = yield* Effect.forEach(people, (person) =>
    Effect.gen(function* () {
      const invitation: Organization.Invitation = yield* owner.invitations.create({
        payload: { email: person.email, role: person.role },
      });
      const client = yield* signIn(baseUrl, config.provider, person);
      yield* client.invitations.accept({ params: { invitationId: invitation.id } });
      return client;
    }).pipe(step(`invite ${person.email} as ${person.role}`)),
  );
  yield* owner.invitations
    .create({ payload: { email: "dave@example.com", role: "member" } })
    .pipe(step("invite dave@example.com (left pending)"));
  const members = yield* owner.organization.members().pipe(step("list members"));
  const userId = (email: string) =>
    Effect.fromOption(Arr.findFirst(members, (member) => member.user.email === email)).pipe(
      Effect.map((member) => member.user.id),
      Effect.mapError(() => new SeedFailed({ step: `find member ${email}` })),
    );
  const [alice, bob, carol] = clients;

  // Teams.
  const platform = yield* owner.teams.create({ payload: { name: "Platform" } }).pipe(step("create team Platform"));
  const frontend = yield* owner.teams.create({ payload: { name: "Frontend" } }).pipe(step("create team Frontend"));
  yield* Effect.forEach(
    [
      [platform.id, "alice@example.com"],
      [platform.id, "bob@example.com"],
      [frontend.id, "carol@example.com"],
      [frontend.id, config.ownerEmail],
    ] as const,
    ([teamId, email]) =>
      Effect.flatMap(userId(email), (id) =>
        owner.teams.addMember({ params: { teamId }, payload: { userId: id } }),
      ).pipe(step(`add ${email} to a team`)),
  );

  // Clients and an API token (its secret is what a harness on the build server would send).
  const laptop = yield* owner.clients.create({ payload: { name: "olivia-macbook" } }).pipe(step("create client"));
  // Its harness finds tools with hub_search_tools and runs them with hub_call_tool, as the calls below do.
  const buildServer = yield* owner.clients
    .create({ payload: { name: "build-server", toolLoading: "search", signals: ["ci"] } })
    .pipe(step("create client build-server"));
  const desktop = yield* owner.clients
    .create({ payload: { name: "olivia-desktop" } })
    .pipe(step("create client olivia-desktop"));
  yield* Effect.forEach(
    [
      [laptop, ["work"]],
      [desktop, ["work"]],
      [buildServer, ["ci", "server"]],
    ] as const,
    ([client, signals]) =>
      owner.clients
        .update({ params: { clientId: client.id }, payload: { signals } })
        .pipe(step(`signal ${client.name}`)),
  );
  const token = yield* owner.clients
    .createApiToken({ params: { clientId: buildServer.id }, payload: { name: "CI" } })
    .pipe(step("create API token"));
  if (alice !== undefined) {
    const thinkpad = yield* alice.clients
      .create({ payload: { name: "alice-thinkpad" } })
      .pipe(step("create Alice's client"));
    yield* alice.clients
      .createApiToken({ params: { clientId: thinkpad.id }, payload: { name: "Claude Code" } })
      .pipe(step("create Alice's token"));
  }

  // A shared credential: the Ops server's service account.
  const opsCredential = yield* owner.credentials
    .create({
      payload: {
        name: "Ops service account",
        owner: Credential.SharedOwner.cases.Org.make({}),
        secret: Credential.SecretInput.cases.Bearer.make({ token: config.opsToken }),
      },
    })
    .pipe(step("create shared credential"));

  // Resources.
  const resources: ReadonlyArray<Resource.CreateResource> = [
    {
      id: Resource.ResourceId.make("demo-tools"),
      name: "Demo tools",
      description: "Weather, dice and handbook search from the local demo MCP server",
      spec: mcpServer({
        url: `${config.demoMcpUrl}/mcp`,
        auth: [Resource.McpAuthMethod.cases.None.make({})],
        policy: { default: "allow", tools: { delete_branch: "ask" } },
      }),
    },
    {
      id: Resource.ResourceId.make("ops"),
      name: "Ops",
      description: "Deployments, restarts and logs; found with search_tools",
      spec: mcpServer({
        url: `${config.demoMcpUrl}/ops/mcp`,
        // Your own token first; the organization's service account for everyone without one.
        auth: [
          Resource.McpAuthMethod.cases.Bearer.make({}),
          Resource.McpAuthMethod.cases.Shared.make({ credentialId: opsCredential.id }),
        ],
        policy: { default: "allow", tools: { restart_service: "ask" } },
      }),
    },
    {
      id: Resource.ResourceId.make("linear"),
      name: "Linear",
      description: "Issues and projects; each person signs in with their own Linear account",
      spec: mcpServer({
        url: "https://mcp.linear.app/mcp",
        auth: [
          Resource.McpAuthMethod.cases.OAuth.make({
            key: "oauth",
            label: "Linear account",
            settings: { clientId: null, scopes: "", redirect: "hub", loopbackPort: 33_418 },
          }),
        ],
        policy: { default: "allow", tools: {} },
      }),
    },
    {
      id: Resource.ResourceId.make("sentry"),
      name: "Sentry",
      description: "Errors and releases; signs in through a loopback redirect",
      spec: mcpServer({
        url: "https://mcp.sentry.dev/mcp",
        auth: [
          Resource.McpAuthMethod.cases.OAuth.make({
            key: "oauth",
            label: "Sentry account",
            settings: { clientId: null, scopes: "", redirect: "loopback", loopbackPort: 33_418 },
          }),
        ],
        policy: { default: "ask", tools: {} },
      }),
    },
    {
      id: Resource.ResourceId.make("handbook"),
      name: "Engineering handbook",
      description: "How Acme builds and ships software",
      spec: Resource.ResourceSpec.cases.Instructions.make({ content: handbook, order: 100 }),
    },
    {
      id: Resource.ResourceId.make("on-call"),
      name: "Platform on-call notes",
      description: "What to check before touching production",
      spec: Resource.ResourceSpec.cases.Instructions.make({
        content: onCall,
        order: Resource.defaultInstructionsOrder,
      }),
    },
    {
      id: Resource.ResourceId.make("review-pr"),
      name: "Review a pull request",
      description: "A structured code review against the handbook",
      spec: Resource.ResourceSpec.cases.Prompt.make({
        arguments: [
          { name: "url", description: "The pull request's URL", required: true },
          { name: "focus", description: "What to pay most attention to", required: false },
        ],
        template: reviewTemplate,
      }),
    },
  ];
  yield* Effect.forEach(resources, (payload) =>
    owner.resources.create({ payload }).pipe(step(`create resource ${payload.id}`)),
  );
  // A member's own server: only Alice gets it until an owner or admin shares it.
  if (alice !== undefined) {
    const scratch = Resource.ResourceId.make("alice-scratch");
    yield* alice.resources
      .create({
        payload: {
          id: scratch,
          name: "Alice's scratch tools",
          description: "The demo server, added by Alice for herself",
          spec: mcpServer({
            url: `${config.demoMcpUrl}/mcp`,
            auth: [Resource.McpAuthMethod.cases.None.make({})],
            policy: { default: "allow", tools: {} },
          }),
          personal: true,
        },
      })
      .pipe(step("create Alice's personal server"));
    yield* alice.resources
      .share({ params: { resourceId: scratch }, payload: Resource.ShareResource.cases.Me.make({}) })
      .pipe(step("assign Alice's personal server to her"));
  }

  // Skills: Matt Pocock's engineering skills, tracking `main`; a few become resources.
  const source = yield* owner.skills
    .create({
      payload: {
        id: Skill.SkillSourceId.make("mattpocock-skills"),
        name: "Matt Pocock's engineering skills",
        repositoryUrl: "https://github.com/mattpocock/skills.git",
        subpath: "skills/engineering",
        policy: "branch",
        ref: "main",
        credentialId: null,
        createResources: false,
      },
    })
    .pipe(step("import skill source (clones from GitHub)"));
  const wanted = new Set(["code-review", "tdd", "diagnosing-bugs", "domain-modeling", "grill-with-docs"]);
  const skills = source.skills.filter((skill) => wanted.has(skill.name));
  yield* Effect.forEach(skills, (skill) =>
    owner.resources
      .create({
        payload: {
          id: Resource.ResourceId.make(skill.name),
          name: skill.name,
          description: skill.description.slice(0, 2000),
          spec: Resource.ResourceSpec.cases.Skill.make({
            sourceId: source.id,
            skillName: skill.name,
            servedName: skill.name,
          }),
        },
      })
      .pipe(step(`create skill resource ${skill.name}`)),
  );
  const skillItems = skills.map((skill) => resourceItem(skill.name));

  // Bundles: two, one including the other.
  const bundles: ReadonlyArray<Bundle.CreateBundle> = [
    {
      id: Bundle.BundleId.make("engineering-skills"),
      name: "Engineering skills",
      description: "Review, TDD and debugging skills for every engineer",
      items: skillItems,
    },
    {
      id: Bundle.BundleId.make("platform-toolkit"),
      name: "Platform toolkit",
      description: "Ops access, the on-call notes and the engineering skills",
      items: [
        resourceItem("ops"),
        resourceItem("on-call"),
        resourceItem("review-pr"),
        bundleItem("engineering-skills"),
      ],
    },
  ];
  yield* Effect.forEach(bundles, (payload) =>
    owner.bundles.create({ payload }).pipe(step(`create bundle ${payload.id}`)),
  );

  // Rules of every owner, with each cascade mode and each kind of condition; one per owner, conditions and mode, so
  // the first three of mine are one batch.
  const rules: ReadonlyArray<Rule.CreateRule> = [
    rule(Owner.cases.Org.make({}), "add", resourceItem("handbook"), "enforce"),
    rule(Owner.cases.Org.make({}), "add", [resourceItem("demo-tools"), bundleItem("engineering-skills")], "default"),
    rule(Owner.cases.Org.make({}), "add", resourceItem("linear"), "optional"),
    rule(Owner.cases.Team.make({ teamId: platform.id }), "add", bundleItem("platform-toolkit"), "enforce"),
    rule(Owner.cases.Team.make({ teamId: platform.id }), "add", resourceItem("sentry"), "default"),
    rule(Owner.cases.Team.make({ teamId: frontend.id }), "add", resourceItem("sentry"), "optional"),
    rule(me, "add", resourceItem("linear")),
    rule(me, "add", resourceItem("review-pr")),
    rule(me, "remove", resourceItem("linear"), "default", { signals: ["server"] }, "Disable linear on servers"),
    rule(me, "add", resourceItem("ops"), "default", { signals: [`client:${buildServer.name}`] }, "Ops on build server"),
    rule(
      me,
      "add",
      resourceItem("sentry"),
      "default",
      {
        signals: ["work"],
        path: ["/home/olivia/work/acme/**", "/home/olivia/work/acme-legacy/**"],
      },
      "Sentry in acme repos",
    ),
    rule(me, "remove", resourceItem("tdd"), "default", { gitRemote: ["github.com/acme/*"] }, "Disable TDD in acme"),
    rule(
      me,
      "add",
      [resourceItem("on-call"), resourceItem("ops")],
      "default",
      {
        signals: ["harness:claude-code", "harness:codex"],
      },
      "Ops for coding harnesses",
    ),
    // One rule doing all three, with a tool policy tightened by pattern.
    {
      name: "OpenCode custom stack",
      description: "Enable demo tools with safety tightenings, offer linear, disable tdd",
      owner: me,
      when: { signals: ["harness:opencode"] },
      on: [resourceItem("demo-tools")],
      offer: [resourceItem("linear")],
      off: [resourceItem("tdd")],
      mode: "default",
      tighten: {
        [Resource.ResourceId.make("demo-tools")]: {
          default: "allow",
          tools: { "build_*": "ask", "delete_*": "block" },
        },
      },
    },
  ];
  yield* Effect.forEach(rules, (payload, index) =>
    owner.rules.create({ payload }).pipe(step(`create rule ${index + 1} of ${rules.length}`)),
  );
  if (bob !== undefined && carol !== undefined) {
    yield* bob.rules
      .create({ payload: rule(me, "remove", resourceItem("demo-tools")) })
      .pipe(step("Bob removes the demo tools for himself"));
    yield* carol.rules
      .create({ payload: rule(me, "add", resourceItem("sentry")) })
      .pipe(step("Carol opts in to Sentry"));
  }

  // A harness on the build server makes some tool calls: allowed ones land in the audit log, `ask` ones wait for
  // approval (this client cannot answer elicitations).
  yield* Effect.scoped(
    Effect.gen(function* () {
      const mcp = yield* makeMcpClient({
        url: `${baseUrl}/mcp`,
        clientInfo: { name: "agx-hub-seed", version: "0.0.0" },
      }).pipe(Effect.updateService(McpHttp, HttpClient.mapRequest(HttpClientRequest.bearerToken(token.secret))));
      const call = (name: string, args: McpSchema.ToolArguments) =>
        mcp.callTool(name, args).pipe(
          Effect.asVoid,
          Effect.catchTag("McpToolError", (error) => Effect.logInfo(`${name}: ${error.message}`)),
        );
      yield* call("hub_set_context", { path: "/srv/ci/acme-api" });
      yield* call("hub_call_tool", { server: "demo-tools", tool: "get_weather", arguments: { city: "Lisbon" } });
      yield* call("hub_call_tool", { server: "demo-tools", tool: "roll_dice", arguments: { sides: 20, count: 2 } });
      yield* call("hub_call_tool", { server: "demo-tools", tool: "search_docs", arguments: { query: "deploy" } });
      yield* call("hub_call_tool", { server: "ops", tool: "list_deployments", arguments: {} });
      yield* call("hub_call_tool", { server: "ops", tool: "tail_logs", arguments: { service: "worker" } });
      yield* call("hub_call_tool", {
        server: "demo-tools",
        tool: "delete_branch",
        arguments: { name: "feature/old-experiment" },
      });
      yield* call("hub_call_tool", { server: "ops", tool: "restart_service", arguments: { service: "worker" } });
    }),
  ).pipe(step("make tool calls through the MCP endpoint as the build server"));

  yield* Effect.logInfo(
    `Seeded. Sign in at ${baseUrl} as ${config.ownerEmail}; client ${buildServer.name} has the API token ${token.token.name}`,
  );
});

// Redirects stay unfollowed so the sign-in sees each hop (see `signIn`).
const layer = Layer.provideMerge(
  McpHttpLive,
  FetchHttpClient.layer.pipe(Layer.provide(Layer.succeed(FetchHttpClient.RequestInit, { redirect: "manual" }))),
);

program.pipe(Effect.provide(layer), NodeRuntime.runMain);
