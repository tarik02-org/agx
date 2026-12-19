/**
 * What agx hub serves agx launchers for system prompt edits (ADR 0018), only to sessions that send
 * `SystemPrompt.launcherHeader`: the selection's `SystemPrompt` resources as the MCP resource `SystemPrompt.servedUri`,
 * and the tool `SystemPrompt.putToolName` that keeps the default prompts they capture.
 */
import type * as Audit from "@agx-hub/domain/Audit";
import * as Resource from "@agx-hub/domain/Resource";
import type * as Selection from "@agx-hub/domain/Selection";
import * as SystemPrompt from "@agx-hub/domain/SystemPrompt";
import * as McpSchema from "@agx-hub/mcp/McpSchema";
import * as McpServer from "@agx-hub/mcp/McpServer";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Headers from "effect/http/Headers";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import type * as AuditLog from "./AuditLog.ts";
import type * as HarnessAuth from "./HarnessAuth.ts";
import type * as SystemPrompts from "./SystemPrompts.ts";
import * as Unexpected from "./Unexpected.ts";

const mimeType = "application/json";

/** Whether the request comes from an agx launcher that applies system prompt edits (`X-Agx-System-Prompts: 1`). */
export const isLauncher = (headers: Headers.Headers): boolean =>
  Headers.get(headers, SystemPrompt.launcherHeader).pipe(Option.exists((value) => value.trim() === "1"));

/** The selection's system prompt edits, as agx launchers read them, in selection order. */
export const servedOf = (selection: Selection.Selection): SystemPrompt.Served => ({
  edits: selection.selected.flatMap(({ resource }): ReadonlyArray<SystemPrompt.ServedEdit> =>
    Resource.ResourceSpec.guards.SystemPrompt(resource.spec)
      ? [
          {
            id: resource.id,
            name: resource.name,
            target: resource.spec.target,
            mode: resource.spec.mode,
            text: resource.spec.content,
            patch: resource.spec.patch,
            order: resource.spec.order,
            on_miss: resource.spec.onMiss,
          },
        ]
      : [],
  ),
});

const encodeServed = Schema.encodeEffect(Schema.fromJsonString(SystemPrompt.Served));

/** `SystemPrompt.servedUri` with the selection's edits, as one resource source of an MCP request. */
export const resourcesOf = (selection: Selection.Selection): Effect.Effect<McpServer.Resources<never>> =>
  Effect.map(encodeServed(servedOf(selection)).pipe(Unexpected.orDie), (text) => ({
    list: Effect.succeed([
      {
        uri: SystemPrompt.servedUri,
        name: "system-prompts",
        title: "System prompt edits",
        description: "The system prompt edits agx hub selected for this session, for agx launchers to apply.",
        mimeType,
      },
    ]),
    templates: Effect.succeed([]),
    read: (uri) =>
      Effect.succeed(uri === SystemPrompt.servedUri ? Option.some([{ uri, mimeType, text }]) : Option.none()),
  }));

/** What the put tool needs beyond the service: who calls, and where its calls are audited. */
export interface PutCaller {
  readonly principal: HarnessAuth.Principal;
  readonly by: SystemPrompts.Capturer;
  readonly agent: Audit.Agent;
}

/** The tool agx launchers push a captured default prompt with; every call is audited like a management change. */
export const putTool = (
  systemPrompts: SystemPrompts.SystemPrompts["Service"],
  auditLog: AuditLog.AuditLog["Service"],
  caller: PutCaller,
): McpServer.Tool<never> =>
  McpServer.tool({
    name: SystemPrompt.putToolName,
    title: "Keep a captured system prompt",
    description:
      "For agx launchers: keeps the default system prompt a harness version sends with a model, as the launcher " +
      "captured it without machine-specific sections, so the web app can preview system prompt edits against it. " +
      "Replaces the one kept for the same harness, version and model.",
    annotations: { idempotentHint: true },
    parameters: SystemPrompt.CapturedInput,
    handler: (input) =>
      Effect.gen(function* () {
        const started = yield* Clock.currentTimeMillis;
        const record = (outcome: Audit.Outcome) =>
          Effect.flatMap(Clock.currentTimeMillis, (ended) =>
            auditLog.record(
              {
                organizationId: caller.by.organizationId,
                userId: caller.principal.user.id,
                client: { id: caller.principal.client.id, name: caller.principal.client.name },
                resourceId: null,
                tool: SystemPrompt.putToolName,
                agent: caller.agent,
              },
              outcome,
              ended - started,
            ),
          ).pipe(Effect.catchCause((cause) => Effect.logWarning("Could not record a system prompt capture", cause)));
        const kept = yield* systemPrompts.capture(caller.by, input).pipe(
          Effect.tapError(() => record("error")),
          Unexpected.orDie,
        );
        yield* record("ok");
        return {
          content: [
            McpSchema.text(
              `Kept the ${kept.harness} ${kept.version} system prompt for ${kept.model} as ${kept.id} ` +
                `(${kept.length} characters, sha256 ${kept.digest}).`,
            ),
          ],
        };
      }),
  });
