/**
 * Built-in MCP tools for managing durable background calls (`hub_call_start`, `hub_call_status`, `hub_call_wait`,
 * `hub_call_list`, `hub_call_watch`) and the auto-background wrapper for hub-owned tools.
 */
import * as Audit from "@agx-hub/domain/Audit";
import * as McpError from "@agx-hub/mcp/McpError";
import * as McpSchema from "@agx-hub/mcp/McpSchema";
import * as McpServer from "@agx-hub/mcp/McpServer";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as BackgroundCallStore from "./BackgroundCallStore.ts";
import * as BackgroundCalls from "./BackgroundCalls.ts";
import type * as HarnessAuth from "./HarnessAuth.ts";
import * as ManagementInput from "./ManagementInput.ts";
import type * as McpContexts from "./McpContexts.ts";
import * as Unexpected from "./Unexpected.ts";
import type * as UpstreamServing from "./UpstreamServing.ts";

const StartParameters = Schema.Struct({
  server: Schema.optionalKey(
    Schema.String.annotate({
      description:
        'The server ID (as hub_search_tools answers it), or "@agx-hub" (default when omitted) for agx hub\'s own tools',
    }),
  ),
  tool: Schema.String.annotate({
    description: "The tool name on that server, or a built-in hub tool name",
  }),
  arguments: Schema.optionalKey(McpSchema.ToolArguments),
});

const StatusParameters = Schema.Struct({
  call_id: BackgroundCallStore.CallId.annotate({ description: "The background call ID" }),
});

const WaitParameters = Schema.Struct({
  call_ids: Schema.Array(BackgroundCallStore.CallId)
    .check(Schema.isMinLength(1), Schema.isMaxLength(100))
    .annotate({ description: "Background call IDs from this session to wait for" }),
  mode: Schema.optionalKey(
    Schema.Literals(["all", "any", "at_least"]).annotate({
      description: 'When to return: "all" (default), "any", or "at_least"',
    }),
  ),
  count: Schema.optionalKey(
    Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)).annotate({
      description: 'Number of settled calls required when mode is "at_least"',
    }),
  ),
  fail_fast: Schema.optionalKey(
    Schema.Boolean.annotate({
      description: "Return immediately if any call settles as failed, denied, or expired",
    }),
  ),
  timeout_seconds: Schema.optionalKey(
    Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: BackgroundCalls.maxWaitTimeoutSeconds })).annotate({
      description: `Maximum seconds to wait (default ${BackgroundCalls.defaultWaitTimeoutSeconds}, max ${BackgroundCalls.maxWaitTimeoutSeconds})`,
    }),
  ),
});

const ListParameters = Schema.Struct({
  status: Schema.optionalKey(
    Schema.Union([
      BackgroundCallStore.CallStatus,
      Schema.Array(BackgroundCallStore.CallStatus).check(Schema.isMinLength(1)),
    ]).annotate({ description: "Filter by one status or a list of statuses" }),
  ),
  limit: Schema.optionalKey(
    Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 100 })).annotate({
      description: "Maximum number of calls to return (default 50, max 100)",
    }),
  ),
});

const WatchParameters = Schema.Struct({
  call_id: BackgroundCallStore.CallId.annotate({ description: "The background call ID" }),
  callback_url: Schema.String.annotate({
    description: "HTTPS URL to receive a JSON POST when the call settles",
  }),
  secret: Schema.optionalKey(
    Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(256)).annotate({
      description: "Optional HMAC-SHA256 signing secret (sent as X-Hub-Signature-256: sha256=<hex>)",
    }),
  ),
});

const CallToolArgs = Schema.Struct({
  server: Schema.String,
  tool: Schema.String,
  arguments: Schema.optionalKey(McpSchema.ToolArguments),
});
const decodeCallToolArgs = Schema.decodeUnknownEffect(CallToolArgs);
const decodeApplyParams = Schema.decodeUnknownOption(ManagementInput.ApplyParameters);
const decodeEditSkillParams = Schema.decodeUnknownOption(ManagementInput.EditSkillParameters);

const WaitResultSchema = Schema.Struct({
  timed_out: Schema.Boolean,
  calls: Schema.Array(BackgroundCalls.CallDetail),
});

const ListResultSchema = Schema.Struct({
  calls: Schema.Array(BackgroundCalls.CallSummary),
});

const WatchResultSchema = Schema.Struct({
  watch_id: BackgroundCallStore.WatchId,
  call_id: BackgroundCallStore.CallId,
  callback_url: Schema.String,
  status: BackgroundCallStore.DeliveryStatus,
});

const statusResult = McpServer.jsonResult(BackgroundCalls.CallDetail);
const waitResult = McpServer.jsonResult(WaitResultSchema);
const listResult = McpServer.jsonResult(ListResultSchema);
const watchResult = McpServer.jsonResult(WatchResultSchema);

const controlToolNames = new Set([
  "hub_call_start",
  "hub_call_status",
  "hub_call_wait",
  "hub_call_list",
  "hub_call_watch",
]);

const backgroundToolCall: McpServer.ToolCall = {
  canElicit: false,
  canElicitUrl: false,
  elicited: () => Option.none(),
  wantsProgress: false,
  progress: () => Effect.void,
  log: () => Effect.void,
};

export interface HubToolEntry {
  readonly tool: McpServer.Tool<never>;
  /** Variant used when `hub_call_start` invokes an approval-gated hub tool directly. */
  readonly backgroundTool?: McpServer.Tool<never> | undefined;
  readonly kind: BackgroundCallStore.CallKind;
}

export interface ToolsInput {
  readonly principal: HarnessAuth.Principal;
  readonly key: McpContexts.Key;
  readonly backgroundCalls: BackgroundCalls.BackgroundCalls["Service"];
  readonly contexts: McpContexts.McpContexts["Service"];
  readonly upstream: UpstreamServing.Upstream;
  readonly hubTools: ReadonlyMap<string, HubToolEntry>;
}

/** Whether a hub tool invocation will hit a web-app approval gate before running. */
const needsHubApproval = (toolName: string, args: McpSchema.ToolArguments): boolean => {
  if (toolName === "hub_request_access") {
    return true;
  }
  if (toolName === "hub_apply") {
    const parsed = decodeApplyParams(args);
    return Option.isSome(parsed) && parsed.value.changes.some(ManagementInput.isDestructive);
  }
  if (toolName === "hub_edit_skill") {
    const parsed = decodeEditSkillParams(args);
    return Option.isSome(parsed) && parsed.value.action === "delete";
  }
  return false;
};

/** Wraps a hub-owned tool so long-running executions auto-background after `backgroundAfter`. */
export const wrapHubTool = (
  principal: HarnessAuth.Principal,
  key: McpContexts.Key,
  contexts: McpContexts.McpContexts["Service"],
  backgroundCalls: BackgroundCalls.BackgroundCalls["Service"],
  kind: BackgroundCallStore.CallKind,
  tool: McpServer.Tool<never>,
): McpServer.Tool<never> => ({
  ...tool,
  handler: (args, call) => {
    const maxWait = backgroundCalls.backgroundAfter;
    if (Duration.isZero(maxWait)) {
      return tool.handler(args, call);
    }
    return Effect.gen(function* () {
      const contextId = yield* contexts.ensure(key);
      return yield* backgroundCalls.runInline(
        {
          organizationId: principal.organization?.id ?? null,
          userId: principal.user.id,
          clientId: principal.client.id,
          contextId,
          kind,
          server: Audit.hubServer,
          resourceId: null,
          connectionName: null,
          tool: tool.name,
        },
        maxWait,
        tool.handler(args, call),
      );
    }).pipe(Unexpected.orDie);
  },
});

export const toolsFor = (input: ToolsInput): ReadonlyArray<McpServer.Tool<never>> => {
  const { principal, key, backgroundCalls, contexts, upstream, hubTools } = input;
  const owner = Effect.map(contexts.ensure(key), (contextId): BackgroundCalls.Owner => ({
    userId: principal.user.id,
    contextId,
  }));

  const callStart = McpServer.tool({
    name: "hub_call_start",
    title: "Start a background call",
    description:
      'Starts any tool available in this session in the background and returns its call_id immediately. Pass server (an upstream server ID, or "@agx-hub" / omit for hub tools), tool, and optional arguments. Same permission, policy, and approval checks as calling the tool directly.',
    parameters: StartParameters,
    handler: (params) =>
      Effect.gen(function* () {
        const server = params.server ?? Audit.hubServer;
        const args = params.arguments ?? {};
        if (server !== Audit.hubServer) {
          return yield* upstream.startTool(server, params.tool, args);
        }
        if (controlToolNames.has(params.tool)) {
          return yield* McpError.toolError("hub_call_start", `${params.tool} cannot be started as a background call`);
        }
        if (params.tool === "hub_call_tool" && hubTools.has("hub_call_tool")) {
          const unwrapped = yield* decodeCallToolArgs(args).pipe(
            Effect.mapError((error) => McpError.toolError("hub_call_start", `Invalid arguments: ${error.message}`)),
          );
          return yield* upstream.startTool(unwrapped.server, unwrapped.tool, unwrapped.arguments ?? {});
        }
        const entry = hubTools.get(params.tool);
        if (entry === undefined) {
          return yield* McpError.toolError("hub_call_start", `Tool ${params.tool} is not available in this session`);
        }
        if (entry.backgroundTool !== undefined && needsHubApproval(params.tool, args)) {
          return yield* entry.backgroundTool.handler(args, backgroundToolCall);
        }
        const contextId = yield* contexts.ensure(key);
        return yield* backgroundCalls.startRunning(
          {
            organizationId: principal.organization?.id ?? null,
            userId: principal.user.id,
            clientId: principal.client.id,
            contextId,
            kind: entry.kind,
            server: Audit.hubServer,
            resourceId: null,
            connectionName: null,
            tool: params.tool,
          },
          entry.tool.handler(args, backgroundToolCall),
        );
      }).pipe(Unexpected.orDie),
  });

  const callStatus = McpServer.tool({
    name: "hub_call_status",
    title: "Background call status",
    description:
      "Returns the current status of a background call started in this session (running, pending_approval, completed, failed, denied, or expired), its result or error once settled, and any registered webhook delivery states.",
    annotations: { readOnlyHint: true, idempotentHint: true },
    parameters: StatusParameters,
    handler: (params) =>
      Effect.gen(function* () {
        const detail = yield* backgroundCalls.status(yield* owner, params.call_id);
        return yield* statusResult(detail);
      }).pipe(
        Effect.catchTag("CallNotFound", (error) => Effect.fail(McpError.toolError("hub_call_status", error.message))),
        Unexpected.orDie,
      ),
  });

  const callWait = McpServer.tool({
    name: "hub_call_wait",
    title: "Wait for background calls",
    description: `Blocks until the specified background calls from this session satisfy mode ("all", "any", or "at_least" with count), or any settles unsuccessfully when fail_fast is true, up to timeout_seconds (default ${BackgroundCalls.defaultWaitTimeoutSeconds}, max ${BackgroundCalls.maxWaitTimeoutSeconds}). Returns timed_out and each call's state and outcome.`,
    annotations: { readOnlyHint: true },
    parameters: WaitParameters,
    handler: (params, call) =>
      Effect.gen(function* () {
        const waited = yield* backgroundCalls.wait({
          owner: yield* owner,
          callIds: params.call_ids,
          mode: params.mode ?? "all",
          count: params.count,
          failFast: params.fail_fast ?? false,
          timeoutSeconds: params.timeout_seconds ?? BackgroundCalls.defaultWaitTimeoutSeconds,
          toolCall: call,
        });
        return yield* waitResult(waited);
      }).pipe(
        Effect.catchTags({
          CallNotFound: (error) => Effect.fail(McpError.toolError("hub_call_wait", error.message)),
          InvalidWait: (error) => Effect.fail(McpError.toolError("hub_call_wait", error.message)),
        }),
        Unexpected.orDie,
      ),
  });

  const callList = McpServer.tool({
    name: "hub_call_list",
    title: "List background calls",
    description: "Lists background calls started by this session, newest first, optionally filtered by status.",
    annotations: { readOnlyHint: true, idempotentHint: true },
    parameters: ListParameters,
    handler: (params) =>
      Effect.gen(function* () {
        const statuses =
          params.status === undefined ? undefined : Array.isArray(params.status) ? params.status : [params.status];
        const calls = yield* backgroundCalls.list(yield* owner, { statuses, limit: params.limit ?? 50 });
        return yield* listResult({ calls });
      }).pipe(Unexpected.orDie),
  });

  const callWatch = McpServer.tool({
    name: "hub_call_watch",
    title: "Watch a background call",
    description:
      "Registers an HTTPS callback URL to receive a JSON POST when a background call from this session settles (or immediately if already settled). Pass secret to sign the raw body with X-Hub-Signature-256: sha256=<hex HMAC-SHA256>.",
    parameters: WatchParameters,
    handler: (params) =>
      Effect.gen(function* () {
        const registered = yield* backgroundCalls.watch(yield* owner, {
          callId: params.call_id,
          callbackUrl: params.callback_url,
          secret: params.secret,
        });
        return yield* watchResult(registered);
      }).pipe(
        Effect.catchTags({
          CallNotFound: (error) => Effect.fail(McpError.toolError("hub_call_watch", error.message)),
          InvalidWatch: (error) => Effect.fail(McpError.toolError("hub_call_watch", error.message)),
        }),
        Unexpected.orDie,
      ),
  });

  return [callStart, callStatus, callWait, callList, callWatch];
};
