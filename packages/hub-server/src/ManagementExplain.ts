/** `hub_explain`: what agx hub serves the caller in a context, and the rules that decided it. */
import * as Resource from "@agx-hub/domain/Resource";
import * as Selection from "@agx-hub/domain/Selection";
import * as McpServer from "@agx-hub/mcp/McpServer";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as ManagementInput from "./ManagementInput.ts";
import * as ManagementTool from "./ManagementTool.ts";
import * as SelectionEngine from "./SelectionEngine.ts";

const contextToJson = ManagementInput.toSnakeJson(Selection.Context);
const issuesToJson = ManagementInput.toSnakeJson(Schema.Array(Selection.Issue));

export const explain = (context: ManagementTool.Context): McpServer.Tool<never> =>
  McpServer.tool({
    name: "hub_explain",
    title: "Explain the selection",
    description:
      "Explains what agx hub serves you on this client and why: the rules that turned each resource on or off, and " +
      "for an MCP server whose policy rules tightened its policies (a call gets the strictest any gives the tool). " +
      "resource_id explains one resource, including why it is missing; path or git_remote explains another context " +
      "than this connection's.\n" +
      'Examples: {"resource_id":"github"} · {"path":"/home/me/work/api"}',
    annotations: { readOnlyHint: true, idempotentHint: true },
    parameters: ManagementInput.ExplainParameters,
    handler: (params) =>
      Effect.gen(function* () {
        const { member, principal } = context;
        const selectionContext =
          params.path === undefined && params.git_remote === undefined
            ? context.selection.context
            : Selection.contextOf(params.path, params.git_remote);
        const selection = yield* context.configuration.explain(member.membership, member.userId, {
          clientId: principal.client.id,
          context: selectionContext,
          signals: params.signals ?? context.selection.signals,
        });
        const servers = yield* context.credentials.connections(member);
        // A server the user connects to themselves needs the connection each rule named; others ignore names.
        const connectionsJson = (entry: Selection.Entry): ReadonlyArray<Schema.JsonObject> => {
          const server = servers.find((candidate) => candidate.resourceId === entry.resource.id);
          return entry.connections.map((name): Schema.JsonObject => ({
            name,
            status: server === undefined ? "not_personal" : ManagementInput.statusOf(server, name),
          }));
        };
        const entryJson = (entry: Selection.Entry, on: boolean): Schema.JsonObject => {
          const base = {
            id: entry.resource.id,
            kind: entry.resource.spec._tag,
            name: entry.resource.name,
            on,
            on_request: on ? [] : entry.requestable,
            why: [
              ...entry.steps.map((step) => SelectionEngine.describeStep(step, selection)),
              ...entry.tightenings.map((tightening) => {
                const ctx = tightening.contextName === null ? "" : ` [${tightening.contextName}]`;
                const note = tightening.ruleDescription === "" ? "" : ` — ${tightening.ruleDescription}`;
                return `"${tightening.ruleName}"${ctx} (${SelectionEngine.ruleLabel(tightening.owner, tightening.matched, selection)}): tightens policy${note}`;
              }),
            ],
          };
          return Resource.ResourceSpec.match(entry.resource.spec, {
            McpServer: (): Schema.JsonObject => {
              const served = on ? { ...base, connections: connectionsJson(entry) } : base;
              // What a tool call gets the strictest of: the server's own policy, then each applying tightening.
              return entry.tightenings.length === 0 ? served : { ...served, policies: Selection.policiesOf(entry) };
            },
            Skill: (spec): Schema.JsonObject => ({ ...base, served_name: Resource.servedNameOf(spec) }),
            Instructions: ({ order }): Schema.JsonObject => ({ ...base, order }),
            Prompt: (): Schema.JsonObject => base,
            SystemPrompt: ({ target, mode, order }): Schema.JsonObject => ({ ...base, target, mode, order }),
          });
        };
        const contextJson = yield* contextToJson(selectionContext);
        if (params.resource_id !== undefined) {
          const id = params.resource_id;
          const selected = selection.selected.find((entry) => entry.resource.id === id);
          const entry =
            selected ??
            [...selection.requestable, ...selection.excluded].find((candidate) => candidate.resource.id === id);
          if (entry !== undefined) {
            return yield* ManagementTool.answer({
              context: contextJson,
              resource: entryJson(entry, selected !== undefined),
            });
          }
          const resource = yield* context.configuration.visibleResource(member, id);
          const reason = resource.draft
            ? "It is a draft that nobody gets yet: share it with me (hub_apply share) to finish it."
            : resource.ownerId !== null && resource.ownerId !== member.userId
              ? "It is another member's personal resource: only they get it until it is shared."
              : "No rule turns it on here: hub_apply enable does.";
          return yield* ManagementTool.answer({ context: contextJson, resource: { id, on: false, why: [reason] } });
        }
        return yield* ManagementTool.answer({
          context: contextJson,
          client: principal.client.name,
          selected: selection.selected.map((entry) => entryJson(entry, true)),
          on_request: selection.requestable.map((entry) => entryJson(entry, false)),
          excluded: selection.excluded.map((entry) => entryJson(entry, false)),
          issues: yield* issuesToJson(selection.issues),
        });
      }).pipe(ManagementTool.asToolError("hub_explain")),
  });
