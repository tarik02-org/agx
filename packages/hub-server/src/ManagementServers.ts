/** `hub_add_mcp_server`: adding an upstream MCP server by URL, checked and enabled, with its sign-in link. */
import * as Resource from "@agx-hub/domain/Resource";
import * as ServerProbe from "@agx-hub/domain/ServerProbe";
import * as McpError from "@agx-hub/mcp/McpError";
import * as McpServer from "@agx-hub/mcp/McpServer";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as ManagementApply from "./ManagementApply.ts";
import * as ManagementConnect from "./ManagementConnect.ts";
import * as ManagementInput from "./ManagementInput.ts";
import * as ManagementTool from "./ManagementTool.ts";

export const addServer = (context: ManagementTool.Context): McpServer.Tool<never> =>
  McpServer.tool({
    name: "hub_add_mcp_server",
    title: "Add an MCP server to agx hub",
    description:
      "Adds an upstream MCP server by URL: agx hub checks that it answers and how it signs in, adds it as yours " +
      "(on for you unless enable says otherwise) and, when it needs a sign-in or token, answers the link for the " +
      "user to open. Never pass tokens: agx hub asks the user for them itself. Its tools appear in this session once " +
      "it is connected.\n" +
      'Example: {"url":"https://mcp.linear.app/mcp","labels":["work"]}',
    annotations: { destructiveHint: false, idempotentHint: false, openWorldHint: true },
    parameters: ManagementInput.AddServerParameters,
    handler: (params) =>
      context.audited("hub_add_mcp_server", () =>
        Effect.gen(function* () {
          const { configuration, member, organizationId } = context;
          const found = yield* context.probe.probe(params.url);
          // As in the web app, a server that answers but is not confirmed as MCP may still be added: some only
          // answer MCP once signed in, or behave differently from agx hub's network. So may one that was too slow to
          // answer the probe: some start a session or a container first.
          if (!found.reachable && !found.timedOut) {
            return yield* McpError.toolError(
              "hub_add_mcp_server",
              `${params.url} does not answer: ${found.error ?? "no response"}. Nothing was added.`,
            );
          }
          const taken = new Set((yield* configuration.listResources(organizationId)).map((resource) => resource.id));
          const name = params.name ?? found.suggestedName;
          const id =
            params.id ?? Resource.ResourceId.make(Resource.uniqueSlug(Resource.slugify(name) || "server", taken));
          const created = yield* context.transactions.run(
            Effect.gen(function* () {
              const resource = yield* configuration.createResourceAs(member, {
                id,
                name,
                description:
                  params.description ?? ManagementInput.short(found.server?.instructions?.split("\n")[0] ?? "", 2000),
                spec: Resource.ResourceSpec.cases.McpServer.make({
                  url: params.url,
                  auth: ServerProbe.suggestedAuth(found),
                  policy: Resource.defaultPolicy,
                }),
                labels: params.labels ?? [],
                personal: params.organization !== true,
              });
              yield* ManagementApply.enableResource(context, resource.id, params.enable ?? "me");
              return resource;
            }),
          );
          yield* context.announce;
          const connection = yield* ManagementConnect.connectionOf(context, created.id);
          const next =
            Option.isSome(connection) &&
            ManagementInput.statusOf(connection.value, Resource.defaultConnection) !== "connected" &&
            !connection.value.anonymous
              ? yield* ManagementConnect.startConnection(
                  context,
                  connection.value,
                  Resource.defaultConnection,
                  undefined,
                )
              : null;
          return yield* ManagementTool.answer({
            id: created.id,
            name: created.name,
            url: params.url,
            server: found.server === null ? null : { name: found.server.name, version: found.server.version },
            warning: found.mcp
              ? null
              : found.timedOut
                ? `${found.error ?? "It did not answer in time"}, so agx hub could not check it or how it signs in; ` +
                  "added anyway, without sign-in. If it needs one, change its auth methods in agx hub's web app."
                : `agx hub could not confirm it is an MCP server (${found.error ?? "it did not answer initialize"}); added anyway.`,
            sign_in: found.requiresAuth ? (found.oauth === null ? "token" : `oauth at ${found.oauth.issuer}`) : "none",
            enabled: params.enable ?? "me",
            next_step:
              next === null
                ? "Ready: its tools are served in this session now."
                : `${next.message} Its tools appear in this session once that is done. hub_connect ` +
                  `{"resource_id":"${created.id}"} asks the user inline where the harness supports it.`,
            link: next?.url ?? null,
          });
        }).pipe(ManagementTool.asToolError("hub_add_mcp_server")),
      ),
  });
