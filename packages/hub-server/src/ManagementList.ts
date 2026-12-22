/** `hub_list` and `hub_get`: the management tools that read configuration. */
import * as Bundle from "@agx-hub/domain/Bundle";
import * as NamedContext from "@agx-hub/domain/NamedContext";
import * as Resource from "@agx-hub/domain/Resource";
import * as Rule from "@agx-hub/domain/Rule";
import * as Skill from "@agx-hub/domain/Skill";
import type * as Team from "@agx-hub/domain/Team";
import * as McpServer from "@agx-hub/mcp/McpServer";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as ManagementConnect from "./ManagementConnect.ts";
import * as ManagementInput from "./ManagementInput.ts";
import * as ManagementTool from "./ManagementTool.ts";
import * as SelectionEngine from "./SelectionEngine.ts";

const decodeResourceId = Schema.decodeEffect(Resource.ResourceId);
const decodeSkillSourceId = Schema.decodeUnknownEffect(Skill.SkillSourceId);
const decodeSkillName = Schema.decodeUnknownEffect(Resource.SkillName);
const resourceToJson = ManagementInput.toSnakeJson(Resource.Resource);
const bundleToJson = ManagementInput.toSnakeJson(Bundle.Bundle);
const contextToJson = ManagementInput.toSnakeJson(NamedContext.NamedContext);
const skillSourceToJson = ManagementInput.toSnakeJson(Skill.SkillSource);

const resourceSummary = (context: ManagementTool.Context, resource: Resource.Resource): Schema.JsonObject => {
  const base = {
    id: resource.id,
    kind: resource.spec._tag,
    name: resource.name,
    description: ManagementInput.short(resource.description),
    owner: ManagementInput.ownerLabel(resource, context.member.userId),
    draft: resource.draft,
    labels: [...Resource.allLabels(resource)],
    on_here: context.onHere(resource.id),
  };
  return Resource.ResourceSpec.match(resource.spec, {
    McpServer: ({ url }): Schema.JsonObject => ({ ...base, url }),
    Skill: (spec): Schema.JsonObject => ({
      ...base,
      source: spec.sourceId,
      skill: spec.skillName,
      served_name: Resource.servedNameOf(spec),
    }),
    Instructions: ({ order }): Schema.JsonObject => ({ ...base, order }),
    Prompt: (spec): Schema.JsonObject => ({ ...base, arguments: spec.arguments.map((arg) => arg.name) }),
    SystemPrompt: ({ target, mode, order }): Schema.JsonObject => ({ ...base, target, mode, order }),
  });
};

export const ruleSummary = (context: ManagementTool.Context, rule: Rule.Rule): Schema.JsonObject => ({
  id: rule.id,
  name: rule.name,
  description: rule.description,
  enabled: rule.enabled,
  priority: rule.priority,
  kind: rule.kind,
  owner: SelectionEngine.ownerLabel(rule.owner, context.selection.teams),
  context: rule.contextId,
  when: SelectionEngine.conditionsLabel(rule.when) || (rule.contextId === null ? "always" : ""),
  on: rule.on.map(ManagementInput.targetJson),
  offer: rule.offer.map(ManagementInput.targetJson),
  off: rule.off.map(ManagementInput.targetJson),
  mode: rule.mode,
  tighten: rule.tighten,
  mine: rule.userId === context.member.userId,
});

const listItems = Effect.fn("ManagementList.listItems")(function* (
  context: ManagementTool.Context,
  kind: ManagementInput.ListKind,
  label: string | undefined,
  query: string | undefined,
): Effect.fn.Return<ReadonlyArray<Schema.JsonObject>, ManagementTool.Failure> {
  const { configuration, credentials, clients, member, organizationId, sources } = context;
  switch (kind) {
    case "resource":
    case "server":
    case "skill":
    case "instructions":
    case "prompt":
    case "system_prompt": {
      const want = ManagementInput.resourceKinds[kind];
      return (yield* configuration.visibleResources(member))
        .filter((resource) => want === undefined || Resource.kindOf(resource.spec) === want)
        .filter((resource) => label === undefined || Resource.allLabels(resource).includes(label))
        .filter((resource) => ManagementInput.matchesQuery(query, [resource.id, resource.name, resource.description]))
        .map((resource) => resourceSummary(context, resource));
    }
    case "bundle":
      return (yield* configuration.visibleBundles(member))
        .filter((bundle) => ManagementInput.matchesQuery(query, [bundle.id, bundle.name, bundle.description]))
        .map((bundle): Schema.JsonObject => ({
          id: bundle.id,
          name: bundle.name,
          description: ManagementInput.short(bundle.description),
          owner: ManagementInput.ownerLabel(bundle, member.userId),
          items: bundle.items.map(ManagementInput.targetJson),
        }));
    case "context":
      return (yield* configuration.visibleContexts(member))
        .filter((ctx) => ManagementInput.matchesQuery(query, [ctx.id, ctx.name, ctx.description]))
        .map((ctx): Schema.JsonObject => ({
          id: ctx.id,
          name: ctx.name,
          description: ManagementInput.short(ctx.description),
          owner: ManagementInput.ownerLabel(ctx, member.userId),
          clauses: ctx.clauses.map((clause) => SelectionEngine.conditionsLabel(clause)),
        }));
    case "rule":
      return (yield* configuration.listRules(organizationId, member.userId))
        .filter((rule) => ManagementInput.matchesQuery(query, [rule.id, rule.name, rule.description]))
        .map((rule) => ruleSummary(context, rule));
    case "client":
      return (yield* clients.list(member.userId))
        .filter((client) => ManagementInput.matchesQuery(query, [client.name, ...client.signals]))
        .map((client): Schema.JsonObject => ({
          id: client.id,
          name: client.name,
          signals: [...client.signals],
          this: client.id === context.principal.client.id,
        }));
    case "skill_source":
      return (yield* sources.list(organizationId, context.viewer))
        .filter((source) =>
          ManagementInput.matchesQuery(query, [source.id, source.name, source.git?.repositoryUrl ?? ""]),
        )
        .map((source): Schema.JsonObject => ({
          id: source.id,
          name: source.name,
          kind: source.kind,
          repository: source.git?.repositoryUrl ?? null,
          ref: source.git?.ref ?? null,
          policy: source.git?.policy ?? null,
          locked_commit: source.lockedCommit,
          skills: source.skills.map((skill) => skill.name),
        }));
    case "connection":
      return (yield* credentials.connections(member))
        .filter((connection) =>
          ManagementInput.matchesQuery(query, [connection.resourceId, connection.name, connection.url]),
        )
        .map(ManagementInput.connectionSummary);
    case "credential":
      return (yield* credentials.list(member)).map((credential): Schema.JsonObject => ({
        id: credential.id,
        name: credential.name,
        owner: credential.owner._tag,
        kind: credential.kind,
        server: credential.resourceId,
        signed_in: credential.kind === "oauth" ? (credential.oauth?.connected ?? false) : null,
      }));
    case "team":
      return (yield* context.organizations.teams(organizationId)).map((team: Team.Team): Schema.JsonObject => ({
        id: team.id,
        name: team.name,
        members: team.members.length,
        mine: team.members.some((user) => user.id === member.userId),
      }));
  }
});

export const list = (context: ManagementTool.Context): McpServer.Tool<never> =>
  McpServer.tool({
    name: "hub_list",
    title: "List agx hub configuration",
    description:
      "Lists what agx hub holds that you can see: resources (MCP servers, skills, instructions, prompts), bundles, " +
      "named contexts, rules, skill sources, your connections to servers, credentials, clients or teams. Filter " +
      "resources by kind, label and query; page with limit and offset. Answers the configuration revision to pass to hub_apply.\n" +
      'Examples: {"kind":"server"} · {"label":"work"} · {"kind":"context"} · {"kind":"rule"} · {"kind":"connection"}',
    annotations: { readOnlyHint: true, idempotentHint: true },
    parameters: ManagementInput.ListParameters,
    handler: (params) =>
      Effect.gen(function* () {
        const kind = params.kind ?? "resource";
        const revision = yield* context.revision;
        const items = yield* listItems(context, kind, params.label, params.query);
        const offset = params.offset ?? 0;
        const limit = params.limit ?? 50;
        return yield* ManagementTool.answer({
          revision,
          kind,
          total: items.length,
          items: items.slice(offset, offset + limit),
          next_offset: offset + limit < items.length ? offset + limit : null,
        });
      }).pipe(ManagementTool.asToolError("hub_list")),
  });

const getItem = Effect.fn("ManagementList.getItem")(function* (
  context: ManagementTool.Context,
  kind: ManagementInput.GetKind,
  id: string,
): Effect.fn.Return<Schema.Json, ManagementTool.Failure> {
  const { configuration, member, organizationId, selection, sources, viewer } = context;
  switch (kind) {
    case "resource": {
      const resourceId = yield* decodeResourceId(id);
      const resource = yield* configuration.visibleResource(member, resourceId);
      const connection = Resource.ResourceSpec.guards.McpServer(resource.spec)
        ? yield* ManagementConnect.connectionOf(context, resourceId)
        : Option.none();
      const { selected, requestable, excluded } = selection;
      const entry = [...selected, ...requestable, ...excluded].find(
        (candidate) => candidate.resource.id === resourceId,
      );
      return {
        resource: yield* resourceToJson(resource),
        on_here: context.onHere(resourceId),
        on_request_here: requestable.find((candidate) => candidate.resource.id === resourceId)?.requestable ?? [],
        why: entry === undefined ? [] : entry.steps.map((step) => SelectionEngine.describeStep(step, selection)),
        connection: Option.match(connection, { onNone: () => null, onSome: ManagementInput.connectionSummary }),
      };
    }
    case "bundle": {
      const found = (yield* configuration.visibleBundles(member)).find((bundle) => bundle.id === id);
      if (found === undefined) {
        return yield* new Bundle.BundleNotFound({ bundleId: id });
      }
      return yield* bundleToJson(found);
    }
    case "context": {
      const found = (yield* configuration.visibleContexts(member)).find((ctx) => ctx.id === id);
      if (found === undefined) {
        return yield* new NamedContext.NamedContextNotFound({ contextId: id });
      }
      return yield* contextToJson(found);
    }
    case "rule": {
      const found = (yield* configuration.listRules(organizationId, member.userId)).find((rule) => rule.id === id);
      if (found === undefined) {
        return yield* new Rule.RuleNotFound({ ruleId: id });
      }
      return ruleSummary(context, found);
    }
    case "skill_source": {
      const sourceId = yield* decodeSkillSourceId(id);
      yield* sources.access(organizationId, sourceId, viewer, false);
      const detail = yield* sources.get(organizationId, sourceId);
      return {
        source: yield* skillSourceToJson(detail.source),
        imports: detail.imports.slice(0, 10).map((entry): Schema.JsonObject => ({
          commit: entry.commit,
          ref: entry.resolvedRef,
          at: DateTime.formatIso(entry.importedAt),
          message: entry.message,
          skills: entry.skills.length,
        })),
      };
    }
    case "skill": {
      const [sourcePart, skillPart] = id.split("/");
      const sourceId = yield* decodeSkillSourceId(sourcePart);
      const skillName = yield* decodeSkillName(skillPart);
      yield* sources.access(organizationId, sourceId, viewer, false);
      const contents = yield* sources.contents(organizationId, sourceId, skillName, Option.none());
      return {
        source: sourceId,
        skill: skillName,
        commit: contents.version.commit,
        description: contents.version.description,
        files: contents.files.map((file): Schema.JsonObject => ({
          path: file.path,
          size: file.size,
          executable: file.executable,
          text: file.text === null ? null : ManagementInput.short(file.text, 20_000),
        })),
      };
    }
    case "connection": {
      const resourceId = yield* decodeResourceId(id);
      const found = yield* ManagementConnect.connectionOf(context, resourceId);
      if (Option.isNone(found)) {
        return yield* new Resource.ResourceNotFound({ resourceId });
      }
      return ManagementInput.connectionSummary(found.value);
    }
  }
});

export const get = (context: ManagementTool.Context): McpServer.Tool<never> =>
  McpServer.tool({
    name: "hub_get",
    title: "Get one agx hub item",
    description:
      "Reads one resource, bundle, named context, rule, skill source, skill (with its files) or connection in full, " +
      "with why it is on or off here. Secrets are never included: connections say only how they work and whether they do.\n" +
      'Examples: {"id":"github"} · {"kind":"context","id":"work"} · {"kind":"rule","id":"rul_..."} · {"kind":"connection","id":"linear"}',
    annotations: { readOnlyHint: true, idempotentHint: true },
    parameters: ManagementInput.GetParameters,
    handler: (params) =>
      Effect.gen(function* () {
        const revision = yield* context.revision;
        const item = yield* getItem(context, params.kind ?? "resource", params.id);
        return yield* ManagementTool.answer({ revision, item });
      }).pipe(ManagementTool.asToolError("hub_get")),
  });
