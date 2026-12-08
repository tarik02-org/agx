// @effect-diagnostics nodeBuiltinImport:off
// A process entry point, like `src/main.ts`: the one place the Node listener is created.
/**
 * Two small upstream MCP servers for demos and manual testing (`pnpm --filter @agx-hub/server demo:mcp`):
 *
 * - `/mcp`: "Demo tools", no authentication: `get_weather`, `roll_dice`, `search_docs`, `delete_branch`,
 *   `build_report` (reports progress and logs while it runs) and, while the release freeze is on, `release_freeze`;
 *   the prompt `incident_summary`; the handbook pages as `handbook://<page>` resources and template;
 * - `/ops/mcp`: "Ops", behind `Authorization: Bearer <AGX_HUB_DEMO_OPS_TOKEN>`: `list_deployments`,
 *   `restart_service`, `tail_logs`;
 * - `POST /demo/freeze`: turns the release freeze on or off, which changes the demo tools and announces
 *   `tools/list_changed` to everyone listening (agx hub included), and `resources/updated` for the deploy page.
 *
 * Listens on `AGX_HUB_DEMO_MCP_HOST`:`AGX_HUB_DEMO_MCP_PORT` (default `127.0.0.1:4390`). The answers are canned.
 */
import { McpSchema, McpServer } from "@agx-hub/mcp";
import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";
import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as Config from "effect/Config";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Random from "effect/Random";
import * as Schema from "effect/Schema";
import * as Headers from "effect/http/Headers";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import { createServer } from "node:http";

const text = (value: string) => Effect.succeed({ content: [McpSchema.text(value)] });

const forecasts = ["sunny, 21 °C", "light rain, 14 °C", "overcast, 17 °C", "windy, 12 °C", "clear skies, 24 °C"];

const getWeather = McpServer.tool({
  name: "get_weather",
  description: "Current weather for a city",
  parameters: Schema.Struct({ city: Schema.String }),
  handler: ({ city }) =>
    Effect.flatMap(Random.nextIntBetween(0, forecasts.length, { halfOpen: true }), (index) =>
      text(`${city}: ${forecasts[index] ?? forecasts[0]}`),
    ),
});

const rollDice = McpServer.tool({
  name: "roll_dice",
  description: "Rolls dice and returns each result",
  parameters: Schema.Struct({ sides: Schema.Int, count: Schema.Int }),
  handler: ({ sides, count }) =>
    Effect.flatMap(
      Effect.forEach(Array.from({ length: Math.min(Math.max(count, 1), 20) }), () =>
        Random.nextIntBetween(1, Math.max(sides, 2)),
      ),
      (rolls) => text(`Rolled ${rolls.join(", ")} (total ${rolls.reduce((sum, roll) => sum + roll, 0)})`),
    ),
});

const searchDocs = McpServer.tool({
  name: "search_docs",
  description: "Searches the team handbook and returns matching pages",
  parameters: Schema.Struct({ query: Schema.String }),
  handler: ({ query }) =>
    text(
      [
        `3 pages match "${query}":`,
        "- Deploying services (handbook/deploy.md)",
        "- On-call rotation (handbook/on-call.md)",
        "- Code review checklist (handbook/review.md)",
      ].join("\n"),
    ),
});

const deleteBranch = McpServer.tool({
  name: "delete_branch",
  description: "Deletes a Git branch on the demo forge",
  parameters: Schema.Struct({ name: Schema.String }),
  handler: ({ name }) => text(`Deleted branch ${name}`),
});

const buildReport = McpServer.tool({
  name: "build_report",
  description: "Builds the weekly report, reporting progress as it goes",
  parameters: Schema.Struct({}),
  handler: (_, call) =>
    Effect.gen(function* () {
      for (const [step, label] of ["collecting", "summarizing", "formatting"].entries()) {
        yield* call.progress({ progress: step + 1, total: 3, message: label });
        yield* call.log({ level: "info", logger: "demo", data: `report: ${label}` });
        yield* Effect.sleep("300 millis");
      }
      return { content: [McpSchema.text("Weekly report: 12 deploys, 1 incident, 0 rollbacks")] };
    }),
});

const releaseFreeze = McpServer.tool({
  name: "release_freeze",
  description: "Explains the release freeze that is on right now",
  parameters: Schema.Struct({}),
  handler: () => text("A release freeze is on: deploys need the on-call engineer's approval"),
});

const pages = new Map(
  Object.entries({
    "deploy.md": "# Deploying services\n\nMerge to main; the pipeline deploys api, web and worker in that order.",
    "on-call.md": "# On-call rotation\n\nOne engineer per week; hand over on Monday at 10:00.",
    "review.md": "# Code review checklist\n\nTests, migrations, feature flags, rollback plan.",
  }),
);

const handbook: McpServer.Resources<never> = {
  list: Effect.succeed(
    [...pages.keys()].map((page) => ({ uri: `handbook://${page}`, name: page, mimeType: "text/markdown" })),
  ),
  templates: Effect.succeed([{ uriTemplate: "handbook://{page}", name: "Handbook page", mimeType: "text/markdown" }]),
  read: (uri) => {
    const page = uri.startsWith("handbook://") ? pages.get(uri.slice("handbook://".length)) : undefined;
    return Effect.succeed(
      page === undefined ? Option.none() : Option.some([{ uri, mimeType: "text/markdown", text: page }]),
    );
  },
};

const incidentSummary: McpServer.Prompts<never> = {
  list: Effect.succeed([
    {
      name: "incident_summary",
      title: "Incident summary",
      description: "Drafts the summary of an incident for the status page",
      arguments: [
        { name: "service", description: "The affected service", required: true },
        { name: "impact", description: "What users saw", required: false },
      ],
    },
  ]),
  get: (name, args) =>
    Effect.succeed(
      name === "incident_summary"
        ? Option.some({
            messages: [
              {
                role: "user" as const,
                content: McpSchema.text(
                  `Draft a status page summary of the incident on ${args["service"] ?? "?"}` +
                    ` (impact: ${args["impact"] ?? "unknown"}). Keep it to three sentences.`,
                ),
              },
            ],
          })
        : Option.none(),
    ),
  complete: (name, argument) =>
    Effect.succeed(
      name === "incident_summary" && argument.name === "service"
        ? Option.some({ values: ["api", "web", "worker"].filter((value) => value.startsWith(argument.value)) })
        : Option.none(),
    ),
};

const listDeployments = McpServer.tool({
  name: "list_deployments",
  description: "Lists the current deployments with their versions",
  parameters: Schema.Struct({}),
  handler: () =>
    text(["api        v2.14.1  healthy", "web        v2.14.0  healthy", "worker     v2.13.7  degraded"].join("\n")),
});

const restartService = McpServer.tool({
  name: "restart_service",
  description: "Restarts a service in production",
  parameters: Schema.Struct({ service: Schema.String }),
  handler: ({ service }) => text(`Restarted ${service}`),
});

const tailLogs = McpServer.tool({
  name: "tail_logs",
  description: "The last log lines of a service",
  parameters: Schema.Struct({ service: Schema.String }),
  handler: ({ service }) =>
    text(`[${service}] GET /health 200 2ms\n[${service}] GET /api/me 200 14ms\n[${service}] job sync done`),
});

const demo = HttpRouter.use((router) =>
  Effect.gen(function* () {
    const server = yield* McpServer.make({ name: "agx-hub-demo", version: "1.0.0" });
    const frozen = yield* Ref.make(false);
    const tools = [getWeather, rollDice, searchDocs, deleteBranch, buildReport];
    yield* router.add(
      "*",
      "/mcp",
      Effect.flatMap(Ref.get(frozen), (isFrozen) =>
        server.serve({
          tools: isFrozen ? [...tools, releaseFreeze] : tools,
          prompts: [incidentSummary],
          resources: [handbook],
          clientKey: "demo",
        }),
      ),
    );
    yield* router.add(
      "POST",
      "/demo/freeze",
      Effect.gen(function* () {
        const isFrozen = yield* Ref.updateAndGet(frozen, (value) => !value);
        yield* server.notifier.toolsChanged;
        yield* server.notifier.resourceUpdated("handbook://deploy.md");
        yield* Effect.logInfo(`Release freeze ${isFrozen ? "on" : "off"}; announced tools/list_changed`);
        return HttpServerResponse.jsonUnsafe({ frozen: isFrozen });
      }),
    );
  }),
);

const ops = HttpRouter.use((router) =>
  Effect.gen(function* () {
    const token = yield* Config.String("AGX_HUB_DEMO_OPS_TOKEN").pipe(Config.withDefault("demo-ops-token"));
    const server = yield* McpServer.make({ name: "agx-hub-demo-ops", version: "1.0.0" });
    yield* router.add(
      "*",
      "/ops/mcp",
      Effect.gen(function* () {
        const request = yield* HttpServerRequest.HttpServerRequest;
        const authorized = Option.contains(Headers.get(request.headers, "authorization"), `Bearer ${token}`);
        return authorized
          ? yield* server.serve({ tools: [listDeployments, restartService, tailLogs], clientKey: "demo" })
          : HttpServerResponse.jsonUnsafe({ error: "invalid_token" }, { status: 401 });
      }),
    );
  }),
);

const layerHttpServer = Layer.unwrap(
  Effect.gen(function* () {
    const host = yield* Config.String("AGX_HUB_DEMO_MCP_HOST").pipe(Config.withDefault("127.0.0.1"));
    const port = yield* Config.Port("AGX_HUB_DEMO_MCP_PORT").pipe(Config.withDefault(4390));
    return NodeHttpServer.layer(createServer, { host, port });
  }),
);

HttpRouter.serve(Layer.merge(demo, ops)).pipe(Layer.provide(layerHttpServer), Layer.launch, NodeRuntime.runMain);
