/** `hub_apply`: a batch of configuration changes in one transaction, against the revision the caller read. */
import * as Bundle from "@agx-hub/domain/Bundle";
import * as Client from "@agx-hub/domain/Client";
import * as ContextSignal from "@agx-hub/domain/ContextSignal";
import * as Harness from "@agx-hub/domain/Harness";
import * as NamedContext from "@agx-hub/domain/NamedContext";
import * as Resource from "@agx-hub/domain/Resource";
import * as Rule from "@agx-hub/domain/Rule";
import * as Selection from "@agx-hub/domain/Selection";
import * as Team from "@agx-hub/domain/Team";
import * as McpError from "@agx-hub/mcp/McpError";
import * as McpServer from "@agx-hub/mcp/McpServer";
import * as Effect from "effect/Effect";
import * as Glob from "effect/Glob";
import * as Match from "effect/Match";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import type * as Types from "effect/Types";
import * as ManagementInput from "./ManagementInput.ts";
import * as ManagementList from "./ManagementList.ts";
import * as ManagementTool from "./ManagementTool.ts";
import * as SelectionEngine from "./SelectionEngine.ts";

const decodeLabels = Schema.decodeEffect(Resource.Labels);
const decodeClientName = Schema.decodeEffect(Client.ClientName);
const specToJson = ManagementInput.toSnakeJson(Resource.ResourceSpec);
const applyArguments = ManagementInput.argumentsOf(ManagementInput.ApplyParameters);

/**
 * Resolves a condition clause written by a model: `here` expands to this session's path/remote, `harness:this` and
 * `client:this` expand to this session's harness and client signals.
 */
const clauseFor = Effect.fn("ManagementApply.clauseFor")(function* (
  context: ManagementTool.Context,
  when: ManagementInput.ClauseInput,
): Effect.fn.Return<Rule.Conditions, ManagementTool.Failure> {
  const current = context.selection.context;
  const remote = Selection.gitRemoteOf(current);
  const here = (kind: "path" | "git_remote") =>
    kind === "path"
      ? Selection.Context.guards.Path(current)
        ? Effect.succeed(Glob.escape(current.path))
        : Effect.fail(McpError.toolError("hub_apply", '"here" needs a path set with hub_set_context'))
      : remote !== undefined
        ? Effect.succeed(ManagementInput.concreteRemote(remote))
        : Effect.fail(McpError.toolError("hub_apply", '"here" needs a Git remote set with hub_set_context'));
  const harness = context.selection.signals.find((signal) => ContextSignal.keyOf(signal) === "harness");
  const signals = yield* Effect.forEach(ManagementInput.valuesOf(when.signals), (value) => {
    if (value === "harness:this") {
      return harness === undefined
        ? Effect.fail(McpError.toolError("hub_apply", "Cannot tell which harness this connection is"))
        : Effect.succeed(harness);
    }
    const signal = value === "client:this" ? ContextSignal.ofClient(context.principal.client)[0] : value;
    return signal !== undefined && ManagementInput.isContextSignal(signal)
      ? Effect.succeed(signal)
      : Effect.fail(McpError.toolError("hub_apply", `${value} is no context signal`));
  });
  const path = yield* Effect.forEach(ManagementInput.valuesOf(when.path), (value) =>
    value === "here" ? here("path") : Effect.succeed(value),
  );
  const gitRemote = yield* Effect.forEach(ManagementInput.valuesOf(when.git_remote), (value) =>
    value === "here" ? here("git_remote") : Effect.succeed(ManagementInput.remotePattern(value)),
  );
  return Rule.conditionsOf({ signals, path, gitRemote });
});

const conditionsFor = Effect.fn("ManagementApply.conditionsFor")(function* (
  context: ManagementTool.Context,
  when: ManagementInput.WhenInput | undefined,
): Effect.fn.Return<Rule.Conditions, ManagementTool.Failure> {
  if (when === undefined) {
    return {};
  }
  if (when === "here") {
    const current = context.selection.context;
    const remote = Selection.gitRemoteOf(current);
    if (Selection.Context.guards.Path(current)) {
      return { path: [Glob.escape(current.path)] };
    }
    if (remote !== undefined) {
      return { gitRemote: [ManagementInput.concreteRemote(remote)] };
    }
    return yield* McpError.toolError("hub_apply", 'when "here" needs a context set with hub_set_context');
  }
  return yield* clauseFor(context, when);
});

const itemsOf = (targets: ReadonlyArray<ManagementInput.TargetInput> | undefined) =>
  Effect.forEach(targets ?? [], ManagementInput.itemOf);

const toggle = (
  context: ManagementTool.Context,
  action: Rule.Action,
  targets: ReadonlyArray<Bundle.Item>,
  owner: Rule.Owner,
  contextId: NamedContext.ContextId | null,
  when: Rule.Conditions,
  mode: Rule.CascadeMode | undefined,
  extra?: {
    readonly ruleId?: Rule.RuleId | undefined;
    readonly name?: string | undefined;
    readonly description?: string | undefined;
  },
) => {
  const payload: Types.Mutable<Selection.SetState> = {
    owner,
    contextId,
    when,
    action,
    targets,
    mode,
  };
  if (extra?.ruleId !== undefined) {
    payload.ruleId = extra.ruleId;
  }
  if (extra?.name !== undefined) {
    payload.name = extra.name;
  }
  if (extra?.description !== undefined) {
    payload.description = extra.description;
  }
  return context.configuration.setState(context.member.membership, context.member.userId, payload);
};

/** Turns a resource the caller just added on for them, everywhere or on this client; answers the rule it used. */
export const enableResource = (
  context: ManagementTool.Context,
  resourceId: Resource.ResourceId,
  at: ManagementInput.EnableAt,
) =>
  at === "none"
    ? Effect.succeed(null)
    : Effect.map(
        toggle(
          context,
          "add",
          [Bundle.Item.cases.Resource.make({ resourceId })],
          Rule.Owner.cases.User.make({}),
          null,
          at === "client" ? { signals: ContextSignal.ofClient(context.principal.client).slice(0, 1) } : {},
          undefined,
        ),
        (done) => done.rule,
      );

const runChange = Effect.fn("ManagementApply.runChange")(function* (
  context: ManagementTool.Context,
  change: ManagementInput.Change,
): Effect.fn.Return<Schema.JsonObject, ManagementTool.Failure> {
  const { configuration, credentials, clients, member } = context;
  switch (change.op) {
    case "create_resource": {
      const spec = yield* ManagementInput.decodeSpec(change.spec);
      const baseCreate = {
        id: change.id,
        name: change.name,
        description: change.description ?? "",
        spec,
        labels: change.labels ?? [],
        personal: change.organization !== true,
      };
      const created = yield* configuration.createResourceAs(
        member,
        change.message === undefined ? baseCreate : { ...baseCreate, message: change.message },
      );
      const rule = yield* enableResource(context, created.id, change.enable ?? "me");
      return { op: change.op, id: created.id, owner: ManagementInput.ownerLabel(created, member.userId), rule };
    }
    case "update_resource": {
      const current = yield* configuration.changeableResource(member, change.id);
      const currentSpec = yield* specToJson(current.spec);
      const spec =
        change.spec === undefined
          ? current.spec
          : yield* ManagementInput.decodeSpec(
              Object.fromEntries([
                ...Object.entries(ManagementInput.isJsonObject(currentSpec) ? currentSpec : {}),
                ...Object.entries(change.spec),
                ["_tag", current.spec._tag],
              ]),
            );
      const baseUpdate = {
        name: change.name ?? current.name,
        description: change.description ?? current.description,
        spec,
        labels: change.labels ?? current.labels,
      };
      yield* configuration.updateResourceAs(
        member,
        change.id,
        change.message === undefined ? baseUpdate : { ...baseUpdate, message: change.message },
      );
      return { op: change.op, id: change.id };
    }
    case "delete_resource": {
      yield* configuration.removeResourceAs(member, change.id);
      return { op: change.op, id: change.id };
    }
    case "label": {
      const current = yield* configuration.changeableResource(member, change.id);
      const dropped = new Set(change.remove ?? []);
      const labels = yield* decodeLabels(
        [...new Set([...current.labels, ...(change.add ?? [])])].filter((label) => !dropped.has(label)),
      );
      const updated = yield* configuration.updateResourceAs(member, change.id, {
        name: current.name,
        description: current.description,
        spec: current.spec,
        labels,
      });
      return { op: change.op, id: updated.id, labels: [...updated.labels] };
    }
    case "create_context": {
      const clauses = yield* Effect.forEach(change.clauses, (clause) => clauseFor(context, clause));
      const created = yield* configuration.createContext(member, {
        id: change.id,
        name: change.name,
        description: change.description ?? "",
        clauses,
        personal: change.personal ?? true,
      });
      return {
        op: change.op,
        id: created.id,
        name: created.name,
        owner: ManagementInput.ownerLabel(created, member.userId),
      };
    }
    case "update_context": {
      const current = (yield* configuration.visibleContexts(member)).find((ctx) => ctx.id === change.id);
      if (current === undefined) {
        return yield* new NamedContext.NamedContextNotFound({ contextId: change.id });
      }
      const clauses =
        change.clauses === undefined
          ? current.clauses
          : yield* Effect.forEach(change.clauses, (clause) => clauseFor(context, clause));
      const updated = yield* configuration.updateContext(member, change.id, {
        name: change.name ?? current.name,
        description: change.description ?? current.description,
        clauses,
      });
      return { op: change.op, id: updated.id, name: updated.name };
    }
    case "delete_context": {
      yield* configuration.removeContext(member, change.id);
      return { op: change.op, id: change.id };
    }
    case "enable":
    case "request":
    case "disable": {
      const inputs = [...(change.target === undefined ? [] : [change.target]), ...(change.targets ?? [])];
      if (inputs.length === 0) {
        return yield* McpError.toolError("hub_apply", `${change.op} needs target or targets`);
      }
      const targets = yield* Effect.forEach(inputs, ManagementInput.itemOf);
      const owner = yield* ManagementInput.ownerFor(change.owner ?? "me", change.team);
      const when = yield* conditionsFor(context, change.when);
      const action = ({ enable: "add", request: "request", disable: "remove" } as const)[change.op];
      const done = yield* toggle(context, action, targets, owner, change.context ?? null, when, change.mode, {
        ruleId: change.rule_id,
        name: change.name,
        description: change.description,
      });
      return {
        op: change.op,
        targets: targets.map(ManagementInput.targetJson),
        owner: SelectionEngine.ownerLabel(owner, context.selection.teams),
        context: change.context ?? null,
        when:
          SelectionEngine.conditionsLabel(when) ||
          (change.context === undefined || change.context === null ? "always" : ""),
        rule: done.rule,
        changed_rules: done.changed,
      };
    }
    case "create_rule": {
      const owner = yield* ManagementInput.ownerFor(change.owner ?? "me", change.team);
      const when = yield* conditionsFor(context, change.when);
      const created = yield* configuration.createRule(member.membership, member.userId, {
        name: change.name,
        description: change.description ?? "",
        enabled: change.enabled ?? true,
        priority: change.priority ?? 0,
        kind: "manual",
        owner,
        contextId: change.context ?? null,
        when,
        on: yield* itemsOf(change.on),
        offer: yield* itemsOf(change.offer),
        off: yield* itemsOf(change.off),
        mode: change.mode ?? "default",
        tighten: change.tighten ?? {},
      });
      return { op: change.op, id: created.id, rule: ManagementList.ruleSummary(context, created) };
    }
    case "update_client": {
      const own = yield* clients.list(member.userId);
      const found =
        change.client === "this"
          ? own.find((client) => client.id === context.principal.client.id)
          : own.find((client) => client.name === change.client || client.slug === change.client);
      if (found === undefined) {
        return yield* McpError.toolError("hub_apply", `You have no client named ${change.client}`);
      }
      const name = change.name === undefined ? undefined : yield* decodeClientName(change.name);
      const updated = yield* clients.update(member.userId, found.id, {
        name: name ?? found.name,
        signals: change.signals ?? found.signals,
      });
      return { op: change.op, id: updated.id, name: updated.name, signals: [...updated.signals] };
    }
    case "delete_rule": {
      yield* configuration.removeRule(member.membership, member.userId, change.id);
      return { op: change.op, id: change.id };
    }
    case "update_rule": {
      const baseEdit: Types.Mutable<Rule.EditRule> = {
        on: yield* itemsOf(change.on),
        offer: yield* itemsOf(change.offer),
        off: yield* itemsOf(change.off),
        removeTargets: yield* itemsOf(change.remove_targets),
        tighten: change.tighten ?? {},
      };
      if (change.name !== undefined) {
        baseEdit.name = change.name;
      }
      if (change.description !== undefined) {
        baseEdit.description = change.description;
      }
      if (change.enabled !== undefined) {
        baseEdit.enabled = change.enabled;
      }
      if (change.priority !== undefined) {
        baseEdit.priority = change.priority;
      }
      if (change.context !== undefined) {
        baseEdit.contextId = change.context;
      }
      if (change.when !== undefined) {
        baseEdit.when = yield* conditionsFor(context, change.when);
      }
      const edited = yield* configuration.editRule(member.membership, member.userId, change.id, baseEdit);
      return edited === null
        ? { op: change.op, id: change.id, deleted: true }
        : { op: change.op, id: change.id, rule: ManagementList.ruleSummary(context, edited) };
    }
    case "share": {
      const mode = change.mode ?? "default";
      const team = change.team;
      const share = yield* Match.value(change.with).pipe(
        Match.when("me", () => Effect.succeed(Resource.ShareResource.cases.Me.make({}))),
        Match.when("org", () => Effect.succeed(Resource.ShareResource.cases.Org.make({ mode }))),
        Match.when("team", () =>
          team === undefined
            ? Effect.fail(McpError.toolError("hub_apply", 'with "team" needs team: an ID from hub_list kind team'))
            : Effect.succeed(Resource.ShareResource.cases.Team.make({ teamId: Team.TeamId.make(team), mode })),
        ),
        Match.exhaustive,
      );
      const shared = yield* configuration.shareResource(member.membership, member.userId, change.id, share);
      return { op: change.op, id: shared.id, owner: ManagementInput.ownerLabel(shared, member.userId) };
    }
    case "create_bundle": {
      const bundleInput: Types.Mutable<Bundle.CreateBundle> = {
        id: change.id,
        name: change.name,
        description: change.description ?? "",
        items: yield* ManagementInput.bundleItems(change.items),
      };
      if (change.personal !== undefined) {
        bundleInput.personal = change.personal;
      }
      const created = yield* configuration.createBundle(member, bundleInput);
      return { op: change.op, id: created.id, items: created.items.map(ManagementInput.targetJson) };
    }
    case "update_bundle": {
      const current = (yield* configuration.visibleBundles(member)).find((bundle) => bundle.id === change.id);
      if (current === undefined) {
        return yield* new Bundle.BundleNotFound({ bundleId: change.id });
      }
      const dropped = yield* ManagementInput.bundleItems(change.remove ?? []);
      const base = change.items === undefined ? current.items : yield* ManagementInput.bundleItems(change.items);
      const added = (yield* ManagementInput.bundleItems(change.add ?? [])).filter(
        (item) => !base.some((existing) => ManagementInput.sameItem(existing, item)),
      );
      const updated = yield* configuration.updateBundle(member, change.id, {
        name: change.name ?? current.name,
        description: change.description ?? current.description,
        items: [...base, ...added].filter((item) => !dropped.some((gone) => ManagementInput.sameItem(gone, item))),
      });
      return { op: change.op, id: updated.id, items: updated.items.map(ManagementInput.targetJson) };
    }
    case "delete_bundle": {
      yield* configuration.removeBundle(member, change.id);
      return { op: change.op, id: change.id };
    }
    case "disconnect": {
      const connection = change.connection ?? Resource.defaultConnection;
      yield* credentials.disconnect(member, change.id, connection);
      return { op: change.op, id: change.id, connection };
    }
  }
});

export const apply = (context: ManagementTool.Context): McpServer.Tool<never> =>
  McpServer.tool({
    name: "hub_apply",
    title: "Change agx hub configuration",
    description:
      "Applies a batch of changes in one transaction: all of them, or none if one fails. Pass expected_revision " +
      "(from hub_list or hub_get) so the batch fails when someone changed agx hub since you looked. Deleting a " +
      "resource or bundle and dropping a connection ask the user first. Ops:\n" +
      "- create_resource {id, name, description?, spec, labels?, organization?, enable?: me|client|none}; spec is " +
      '{"_tag":"Instructions","content":"…","order":500}, {"_tag":"Prompt","arguments":[],"template":"…"}, ' +
      '{"_tag":"Skill","source_id":"…","skill_name":"…","served_name":"…"} or a system prompt edit agx launchers ' +
      'apply to the harness\'s own prompt, {"_tag":"SystemPrompt","target":"base|host","mode":"append|prepend|' +
      'replace|patch","content":"…","patch":[{"op":"remove_section","heading":"## Personality"},' +
      '{"op":"replace","match":"…","with":"…","all":false},{"op":"insert_before|insert_after","anchor":"…",' +
      '"text":"…"}],"order":500,"on_miss":"warn|skip"} (content for append/prepend/replace, patch for patch); ' +
      "add MCP servers with hub_add_mcp_server\n" +
      "- update_resource {id, name?, description?, spec?, labels?}\n" +
      "- delete_resource {id} · label {id, add?, remove?}\n" +
      "- create_context {id, name, description?, clauses: [{signals?, path?, git_remote?}], personal?} · " +
      "update_context {id, name?, description?, clauses?} · delete_context {id}: named reusable places (matches if ANY clause holds)\n" +
      "- create_rule {name, description?, enabled?, priority?, owner?: me|team|org, team?, context?, when?, on?, offer?, off?, mode?, tighten?}: " +
      "creates a distinct named rule (no scope-bucket auto-merging). May carry targets and/or standalone policy tightenings " +
      "(keys: <serverId>, label:<label>, or *). signals are context signals: " +
      `harness:<${Harness.known.join("|")}|other> (harness:this), client:<slug> (client:this), client signals, and request signals.\n` +
      "- enable / request / disable {target or targets: {resource|bundle|label, connection?}, owner?, team?, context?, when?, mode?, rule_id?, name?, description?}\n" +
      "- update_rule {id, name?, description?, enabled?, priority?, context?, when?, on?, offer?, off?, remove_targets?, tighten?} · delete_rule {id}\n" +
      "- update_client {client: this|name, name?, signals?}\n" +
      "- share {id, with: me|team|org, team?, mode?}\n" +
      "- create_bundle {id, name, items: [{resource|bundle|label}], personal?} · update_bundle {id, items?|add?|remove?} · delete_bundle {id}\n" +
      "- disconnect {id, connection?}\n" +
      'Example: {"expected_revision":12,"changes":[{"op":"label","id":"github","add":["work"]},' +
      '{"op":"create_rule","name":"Work stack","description":"Work MCPs","context":"work","on":[{"label":"work"}]}]}',
    annotations: { destructiveHint: true, idempotentHint: false },
    parameters: ManagementInput.ApplyParameters,
    handler: (params, call) =>
      context.audited("hub_apply", (finish) =>
        Effect.gen(function* () {
          const destructive = params.changes.filter(ManagementInput.isDestructive);
          if (destructive.length > 0) {
            const args = yield* applyArguments(params);
            const asked = yield* context.approve(
              "hub_apply",
              args,
              call,
              destructive.map(ManagementInput.describeChange),
              finish,
            );
            if (Option.isSome(asked)) {
              return asked.value;
            }
          }
          return yield* context.execute(
            "hub_apply",
            Effect.gen(function* () {
              const applied = yield* context.transactions.run(
                Effect.gen(function* () {
                  const current = yield* context.lockRevision;
                  if (params.expected_revision !== undefined && params.expected_revision !== current) {
                    return yield* McpError.toolError(
                      "hub_apply",
                      `agx hub's configuration changed since revision ${params.expected_revision} (it is at ${current} ` +
                        "now), so nothing was applied. List again, check the changes still make sense, and retry with " +
                        `expected_revision ${current}.`,
                    );
                  }
                  const results: Array<Schema.JsonObject> = [];
                  for (const [index, change] of params.changes.entries()) {
                    results.push(
                      yield* runChange(context, change).pipe(
                        ManagementTool.asToolError(
                          "hub_apply",
                          `Change ${index + 1} (${ManagementInput.describeChange(change)}) failed, so nothing was applied: `,
                        ),
                      ),
                    );
                  }
                  return results;
                }),
              );
              yield* context.announce;
              return yield* ManagementTool.answer({ revision: yield* context.revision, applied });
            }).pipe(ManagementTool.asToolError("hub_apply")),
          );
        }).pipe(ManagementTool.asToolError("hub_apply")),
      ),
  });
