import * as Resource from "@agx-hub/domain/Resource";
import type * as Session from "@agx-hub/domain/Session";
import type * as Approval from "@agx-hub/domain/Approval";
import type * as Audit from "@agx-hub/domain/Audit";
import * as McpError from "@agx-hub/mcp/McpError";
import type * as McpSchema from "@agx-hub/mcp/McpSchema";
import type * as McpServer from "@agx-hub/mcp/McpServer";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as AccessGrants from "./AccessGrants.ts";
import * as AuthConfig from "./AuthConfig.ts";
import * as McpContexts from "./McpContexts.ts";
import * as Approvals from "./Approvals.ts";
import * as AuditLog from "./AuditLog.ts";
import type * as HarnessAuth from "./HarnessAuth.ts";
import * as UpstreamPool from "./UpstreamPool.ts";
import type * as UpstreamServing from "./UpstreamServing.ts";
import { UpstreamCall } from "./UpstreamCall.ts";

/** What the user is asked to allow: the server, tool and client, and a preview of the arguments. */
export const approvalMessage = (
  serverName: string,
  tool: string,
  clientName: string,
  args: Approval.ArgumentsPreview | null,
): string =>
  args === null
    ? `Allow ${serverName} to run ${tool} on ${clientName} with no arguments?`
    : `Allow ${serverName} to run ${tool} on ${clientName} with these arguments?\n\n${args.text}` +
      (args.truncated ? `\n\n(The arguments are longer than shown.)` : "");

/**
 * An upstream result as agx hub answers it: without the protocol's reserved `_meta` keys (the upstream server's
 * info, say), which describe the upstream connection rather than agx hub's.
 */
const forwarded = (result: McpSchema.CallToolResult): McpSchema.CallToolResult => {
  const { _meta: meta, ...rest } = result;
  const kept = Object.entries(meta ?? {}).filter(([key]) => !key.startsWith("io.modelcontextprotocol/"));
  return kept.length === 0 ? rest : { ...rest, _meta: Object.fromEntries(kept) };
};

export const makeUpstreamCall = Effect.fn("makeUpstreamCall")(function* () {
  const pool = yield* UpstreamPool.UpstreamPool;
  const approvals = yield* Approvals.Approvals;
  const auditLog = yield* AuditLog.AuditLog;
  const grants = yield* AccessGrants.AccessGrants;
  const contexts = yield* McpContexts.McpContexts;
  const authConfig = yield* AuthConfig.AuthConfig;
  const origin = authConfig.publicUrl.origin;

  const callUpstream = Effect.fn("UpstreamCall.callUpstream")(function* (
    principal: HarnessAuth.Principal,
    organizationId: Session.OrganizationId,
    session: UpstreamServing.ContextGrants,
    server: UpstreamServing.ReadyServer,
    tool: string,
    args: McpSchema.ToolArguments,
    call: McpServer.ToolCall,
  ) {
    yield* Effect.annotateCurrentSpan("tool", tool);
    const started = yield* Clock.currentTimeMillis;
    const audit: AuditLog.Call = {
      organizationId,
      userId: principal.user.id,
      client: { id: principal.client.id, name: principal.client.name },
      resourceId: server.resource.id,
      tool,
      agent: session.agent,
    };
    const finish = (outcome: Audit.Outcome) =>
      Effect.flatMap(Clock.currentTimeMillis, (ended) =>
        auditLog
          .record(audit, outcome, ended - started)
          .pipe(Effect.catchCause((cause) => Effect.logWarning("Could not record a tool call", cause))),
      );
    const refuse = (text: string) => Effect.fail(McpError.toolError(tool, text));
    const policy = Resource.toolPolicy(server.policies, tool);

    if (policy === "block") {
      yield* finish("blocked");
      return yield* refuse(`The tool ${tool} of ${server.label} is blocked by agx hub's policy`);
    }
    if (policy === "ask") {
      const asked = yield* Approvals.ask(approvals, {
        call: { ...audit, client: { id: principal.client.id, name: principal.client.name } },
        args,
        toolCall: call,
        question: (shown) => approvalMessage(server.label, tool, principal.client.name, shown),
        subject: `The tool ${tool} of ${server.label}`,
        approvalUrl: (approvalId) => `${origin}/approvals?id=${approvalId}`,
        finish,
        session: {
          contextId: yield* contexts.ensure(session.key),
          allowed: session.grants.tools.some(
            (granted) => granted.resourceId === server.resource.id && granted.tool === tool,
          ),
          allow: grants
            .allowTool(session.key, server.resource.id, tool)
            .pipe(Effect.catchCause((cause) => Effect.logWarning("Could not allow a tool for the session", cause))),
        },
      });
      if (Option.isSome(asked)) {
        return asked.value;
      }
    }

    const timeoutSeconds = server.spec.callTimeoutSeconds ?? Resource.defaultCallTimeoutSeconds;
    const result = yield* pool.client(server.key).pipe(
      Effect.flatMap((client) =>
        client.callTool(tool, args, {
          onProgress: call.wantsProgress ? call.progress : undefined,
          onLog: call.log,
          // A pool reached with a shared credential or none carries calls of several users.
          logOwner: server.key.personal ? principal.user.id : undefined,
          timeout: `${timeoutSeconds} seconds`,
        }),
      ),
      Effect.scoped,
      // Connecting to the server counts against the call's time too.
      Effect.timeoutOrElse({
        duration: `${timeoutSeconds} seconds`,
        orElse: () =>
          Effect.fail(new McpError.McpTimeoutError({ method: "tools/call", millis: timeoutSeconds * 1000 })),
      }),
      // The client cancelled the call: the upstream call was cancelled with it (see `McpClient.callTool`).
      Effect.onInterrupt(() => finish("cancelled")),
      Effect.catchTags({
        McpToolError: (error) => Effect.andThen(finish("error"), Effect.fail(error)),
        McpTimeoutError: () =>
          Effect.andThen(
            finish("timed_out"),
            refuse(
              `${server.label} did not answer ${tool} within ${timeoutSeconds} seconds, so agx hub cancelled ` +
                `the call. Try again, or raise the server's call timeout in agx hub if it needs longer.`,
            ),
          ),
        McpProtocolError: (error) =>
          Effect.gen(function* () {
            // A JSON-RPC error is the server's answer; anything else may be a dead connection.
            if (error.code === undefined) {
              yield* pool.forget(server.key);
            }
            yield* finish("failed");
            return yield* refuse(`${server.label} failed: ${error.summary}`);
          }),
        UpstreamFailed: (error) =>
          Effect.gen(function* () {
            yield* pool.forget(server.key);
            yield* finish("failed");
            return yield* refuse(`${server.label} is unreachable: ${error.description}`);
          }),
      }),
    );
    yield* finish("ok");
    return forwarded(result);
  });

  return UpstreamCall.of({ call: callUpstream });
});

export const UpstreamCallLive = Layer.effect(UpstreamCall, makeUpstreamCall());
