import * as Resource from "@agx-hub/domain/Resource";
import type * as Session from "@agx-hub/domain/Session";
import type * as Approval from "@agx-hub/domain/Approval";
import type * as Audit from "@agx-hub/domain/Audit";
import * as McpError from "@agx-hub/mcp/McpError";
import type * as McpSchema from "@agx-hub/mcp/McpSchema";
import type * as McpServer from "@agx-hub/mcp/McpServer";
import * as Clock from "effect/Clock";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as AccessGrants from "./AccessGrants.ts";
import * as AuthConfig from "./AuthConfig.ts";
import * as BackgroundCalls from "./BackgroundCalls.ts";
import * as McpContexts from "./McpContexts.ts";
import * as Approvals from "./Approvals.ts";
import * as AuditLog from "./AuditLog.ts";
import type * as HarnessAuth from "./HarnessAuth.ts";
import * as Unexpected from "./Unexpected.ts";
import * as UpstreamPool from "./UpstreamPool.ts";
import type * as UpstreamServing from "./UpstreamServing.ts";
import { UpstreamCall } from "./UpstreamCall.ts";
import type { DirectCall } from "./UpstreamCall.ts";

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

const backgroundToolCall: McpServer.ToolCall = {
  canElicit: false,
  canElicitUrl: false,
  elicited: () => Option.none(),
  wantsProgress: false,
  progress: () => Effect.void,
  log: () => Effect.void,
};

export const makeUpstreamCall = Effect.fn("makeUpstreamCall")(function* () {
  const pool = yield* UpstreamPool.UpstreamPool;
  const approvals = yield* Approvals.Approvals;
  const auditLog = yield* AuditLog.AuditLog;
  const grants = yield* AccessGrants.AccessGrants;
  const contexts = yield* McpContexts.McpContexts;
  const backgroundCalls = yield* BackgroundCalls.BackgroundCalls;
  const authConfig = yield* AuthConfig.AuthConfig;
  const origin = authConfig.publicUrl.origin;

  const recordOutcome = (audit: AuditLog.Call, started: number) => (outcome: Audit.Outcome) =>
    Effect.flatMap(Clock.currentTimeMillis, (ended) =>
      auditLog
        .record(audit, outcome, ended - started)
        .pipe(Effect.catchCause((cause) => Effect.logWarning("Could not record a tool call", cause))),
    );

  const executeDirect = Effect.fn("UpstreamCall.executeDirect")(function* (direct: DirectCall) {
    const started = yield* Clock.currentTimeMillis;
    const finish = recordOutcome(direct.audit, started);
    const refuse = (text: string) => Effect.fail(McpError.toolError(direct.tool, text));
    const timeoutSeconds = direct.spec.callTimeoutSeconds ?? Resource.defaultCallTimeoutSeconds;
    const result = yield* pool.client(direct.poolKey).pipe(
      Effect.flatMap((client) =>
        client.callTool(direct.tool, direct.args, {
          onProgress: direct.toolCall?.wantsProgress === true ? direct.toolCall.progress : undefined,
          onLog: direct.toolCall?.log,
          logOwner: direct.logOwner,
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
      Effect.onInterrupt(() => finish("cancelled")),
      Effect.catchTags({
        McpToolError: (error) => Effect.andThen(finish("error"), Effect.fail(error)),
        McpTimeoutError: () =>
          Effect.andThen(
            finish("timed_out"),
            refuse(
              `${direct.label} did not answer ${direct.tool} within ${timeoutSeconds} seconds, so agx hub cancelled ` +
                `the call. Try again, or raise the server's call timeout in agx hub if it needs longer.`,
            ),
          ),
        McpProtocolError: (error) =>
          Effect.gen(function* () {
            // A JSON-RPC error is the server's answer; anything else may be a dead connection.
            if (error.code === undefined) {
              yield* pool.forget(direct.poolKey);
            }
            yield* finish("failed");
            return yield* refuse(`${direct.label} failed: ${error.summary}`);
          }),
        UpstreamFailed: (error) =>
          Effect.gen(function* () {
            yield* pool.forget(direct.poolKey);
            yield* finish("failed");
            return yield* refuse(`${direct.label} is unreachable: ${error.description}`);
          }),
      }),
    );
    yield* finish("ok");
    return forwarded(result);
  });

  const run = Effect.fn("UpstreamCall.run")(function* (
    principal: HarnessAuth.Principal,
    organizationId: Session.OrganizationId,
    session: UpstreamServing.ContextGrants,
    server: UpstreamServing.ReadyServer,
    tool: string,
    args: McpSchema.ToolArguments,
    call: McpServer.ToolCall,
    explicitBackground: boolean,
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
    const finish = recordOutcome(audit, started);
    const refuse = (text: string) => Effect.fail(McpError.toolError(tool, text));
    const needsAnnotations = server.policies.some((policy) => policy.annotations !== undefined);
    const toolAnnotations = needsAnnotations
      ? yield* pool.tools.get(server.key).pipe(
          Effect.map((list) => list.find((candidate) => candidate.name === tool)?.annotations),
          Effect.catchTag("UpstreamFailed", () => Effect.undefined),
        )
      : undefined;
    const policy = Resource.toolPolicy(server.policies, tool, toolAnnotations);

    if (policy === "block") {
      yield* finish("blocked");
      return yield* refuse(`The tool ${tool} of ${server.label} is blocked by agx hub's policy`);
    }

    const meta: BackgroundCalls.CallMeta = {
      organizationId,
      userId: principal.user.id,
      clientId: principal.client.id,
      contextKey: session.key,
      kind: "upstream",
      server: server.servedId,
      resourceId: server.resource.id,
      connectionName: server.connection,
      tool,
    };

    if (policy === "ask") {
      const asked = yield* Approvals.ask(approvals, {
        call: { ...audit, client: { id: principal.client.id, name: principal.client.name } },
        args,
        toolCall: explicitBackground ? backgroundToolCall : call,
        question: (shown) => approvalMessage(server.label, tool, principal.client.name, shown),
        subject: `The tool ${tool} of ${server.label}`,
        approvalUrl: (approvalId) => `${origin}/approvals?id=${approvalId}`,
        finish,
        maxWait: explicitBackground ? Duration.zero : approvals.backgroundAfter,
        session: {
          ensureContextId: contexts.ensure(session.key),
          allowed: session.grants.tools.some(
            (granted) => granted.resourceId === server.resource.id && granted.tool === tool,
          ),
          allow: grants
            .allowTool(session.key, server.resource.id, tool)
            .pipe(Effect.catchCause((cause) => Effect.logWarning("Could not allow a tool for the session", cause))),
        },
      });
      const handled = yield* Approvals.AskOutcome.$match(asked, {
        Proceed: () => Effect.succeed<McpServer.ToolAnswer | null>(null),
        InputRequired: ({ input }) => Effect.succeed<McpServer.ToolAnswer | null>(input),
        PendingApproval: ({ approvalId, expiresAt }) =>
          backgroundCalls
            .registerPendingApproval({
              ...meta,
              approvalId,
              expiresAt,
              payload: BackgroundCalls.DeferredPayload.cases.Upstream.make({
                args,
                agent: session.agent,
                servedId: server.servedId,
                label: server.label,
                policies: [...server.policies],
              }),
            })
            .pipe(
              Effect.catchTags({
                CallLimitExceeded: (error) => refuse(error.message),
                CallAlreadySettled: (error) => refuse(error.message),
              }),
            ),
      });
      if (handled !== null) {
        return handled;
      }
    }

    const executeWith = (activeCall?: McpServer.ToolCall) =>
      executeDirect({
        audit,
        poolKey: server.key,
        spec: server.spec,
        label: server.label,
        tool,
        args,
        // A pool reached with a shared credential or none carries calls of several users.
        logOwner: server.key.personal ? principal.user.id : undefined,
        toolCall: activeCall,
      }).pipe(Unexpected.orDie);

    if (explicitBackground) {
      return yield* backgroundCalls
        .startRunning(meta, executeWith(undefined))
        .pipe(Effect.catchTag("CallLimitExceeded", (error) => refuse(error.message)));
    }
    const maxWait = backgroundCalls.backgroundAfter;
    if (Duration.isZero(maxWait)) {
      return yield* executeWith(call);
    }
    const elapsed = (yield* Clock.currentTimeMillis) - started;
    const remainingMillis = Math.max(0, Duration.toMillis(maxWait) - elapsed);
    if (remainingMillis === 0) {
      return yield* backgroundCalls
        .startRunning(meta, executeWith(undefined))
        .pipe(Effect.catchTag("CallLimitExceeded", (error) => refuse(error.message)));
    }
    return yield* backgroundCalls.runInline(meta, Duration.millis(remainingMillis), call, (activeCall) =>
      executeWith(activeCall),
    );
  });

  const callUpstream = (
    principal: HarnessAuth.Principal,
    organizationId: Session.OrganizationId,
    session: UpstreamServing.ContextGrants,
    server: UpstreamServing.ReadyServer,
    tool: string,
    args: McpSchema.ToolArguments,
    call: McpServer.ToolCall,
  ) => run(principal, organizationId, session, server, tool, args, call, false);

  const startBackground = (
    principal: HarnessAuth.Principal,
    organizationId: Session.OrganizationId,
    session: UpstreamServing.ContextGrants,
    server: UpstreamServing.ReadyServer,
    tool: string,
    args: McpSchema.ToolArguments,
  ) =>
    run(principal, organizationId, session, server, tool, args, backgroundToolCall, true).pipe(
      Effect.filterOrElse(
        (answer): answer is McpSchema.CallToolResult => !("elicitations" in answer),
        () => Effect.die("Background call cannot request inline elicitation"),
      ),
    );

  return UpstreamCall.of({ call: callUpstream, startBackground, executeDirect });
});

export const UpstreamCallLive = Layer.effect(UpstreamCall, makeUpstreamCall());
