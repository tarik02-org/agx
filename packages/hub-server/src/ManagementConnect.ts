/** `hub_connect`: the member's own connections to MCP servers, started without secrets passing the model. */
import * as Resource from "@agx-hub/domain/Resource";
import type * as Credential from "@agx-hub/domain/Credential";
import * as McpError from "@agx-hub/mcp/McpError";
import * as McpServer from "@agx-hub/mcp/McpServer";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as ManagementInput from "./ManagementInput.ts";
import * as ManagementTool from "./ManagementTool.ts";
import * as SecretRequests from "./SecretRequests.ts";

/** The member's connection to a server they see that takes a personal method. */
export const connectionOf = Effect.fn("ManagementConnect.connectionOf")(function* (
  context: ManagementTool.Context,
  resourceId: Resource.ResourceId,
) {
  return Option.fromUndefinedOr(
    (yield* context.credentials.connections(context.member)).find((candidate) => candidate.resourceId === resourceId),
  );
});

/**
 * Starts the member's connection to a server with one of its personal methods: an OAuth sign-in link, or a link to
 * paste a token or headers (`SecretRequests`).
 */
export const startConnection = Effect.fn("ManagementConnect.startConnection")(function* (
  context: ManagementTool.Context,
  server: Credential.ServerConnections,
  name: Resource.ConnectionName,
  methodKey: string | undefined,
) {
  const connection = {
    resourceId: server.resourceId,
    name: name === Resource.defaultConnection ? server.name : `${server.name} (connection ${name})`,
  };
  const methods = server.methods.filter((method) => methodKey === undefined || method.key === methodKey);
  const method = methods.find((candidate) => candidate.kind === "oauth") ?? methods[0];
  if (method === undefined) {
    return yield* McpError.toolError(
      "hub_connect",
      methodKey === undefined
        ? `${connection.name} takes no personal sign-in or token`
        : `${connection.name} has no method ${methodKey}; hub_get kind connection lists them`,
    );
  }
  if (method.kind === "oauth") {
    const authorization = yield* context.credentials.authorizeConnection(context.member, connection.resourceId, name, {
      method: method.key,
      returnTo: "/connections",
    });
    const loopback =
      authorization.redirect === "loopback"
        ? ` The provider then sends the browser to ${authorization.redirectUri}, which does not load: paste that ` +
          `address into agx hub's Connections page.`
        : "";
    return {
      url: authorization.authorizationUrl,
      message: `Open this link to sign in to ${connection.name} (${method.label}).${loopback}`,
    };
  }
  const created = yield* context.secretRequests.create(context.member, connection.resourceId, name, method.kind);
  return {
    url: created.url,
    message:
      `Open this link to enter your ${method.kind === "bearer" ? "token" : "headers"} for ${connection.name} in ` +
      `agx hub; it works once, for ${SecretRequests.lifetimeMillis / 60_000} minutes.`,
  };
});

const connectElicitation = "connect";

export const connect = (context: ManagementTool.Context): McpServer.Tool<never> =>
  McpServer.tool({
    name: "hub_connect",
    title: "Connect to an MCP server",
    description:
      "Starts your own connection to an MCP server in agx hub: an OAuth sign-in, or a one-time agx hub page to paste " +
      "a token or headers. Answers the link to give the user; harnesses that support URL elicitation show it " +
      "themselves. The user enters secrets in agx hub, never in this chat. Call it again afterwards to check. " +
      "A user with several accounts on one server keeps a named connection for each (connection); enable a server " +
      "with one by naming it in the hub_apply target.\n" +
      'Examples: {"resource_id":"linear"} · {"resource_id":"jira","connection":"client-x"}',
    annotations: { destructiveHint: false, idempotentHint: false, openWorldHint: true },
    parameters: ManagementInput.ConnectParameters,
    handler: (params, call) =>
      context.audited("hub_connect", () =>
        Effect.gen(function* () {
          const found = yield* connectionOf(context, params.resource_id);
          if (Option.isNone(found)) {
            return yield* McpError.toolError(
              "hub_connect",
              `There is no server ${params.resource_id} you connect to yourself; hub_list kind connection lists them`,
            );
          }
          const server = found.value;
          const name = params.connection ?? Resource.defaultConnection;
          const status = ManagementInput.statusOf(server, name);
          const answered = call.elicited(connectElicitation);
          if (status === "connected" && (params.method === undefined || Option.isSome(answered))) {
            return yield* ManagementTool.answer({
              resource_id: server.resourceId,
              connection: name,
              status: "connected",
              message:
                `Your connection ${name} to ${server.name} works.` +
                (name === Resource.defaultConnection
                  ? ""
                  : ` Enable it with hub_apply enable {"target":{"resource":"${server.resourceId}","connection":"${name}"}}.`),
            });
          }
          const started = yield* startConnection(context, server, name, params.method);
          if (Option.isNone(answered) && call.canElicitUrl) {
            return new McpServer.InputRequired({
              elicitations: { [connectElicitation]: { mode: "url", message: started.message, url: started.url } },
            });
          }
          const prefix = Option.match(answered, {
            onNone: () => "",
            onSome: ({ action }) => (action === "accept" ? "Not connected yet. " : "The user did not open the link. "),
          });
          return yield* ManagementTool.answer({
            resource_id: server.resourceId,
            connection: name,
            status,
            message: `${prefix}${started.message} Call hub_connect again once they are done.`,
            link: started.url,
          });
        }).pipe(ManagementTool.asToolError("hub_connect")),
      ),
  });
