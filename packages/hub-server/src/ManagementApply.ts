/** `hub_apply`: a batch of configuration changes in one transaction, against the revision the caller read. */
import * as Bundle from "@agx-hub/domain/Bundle";
import * as ContextTag from "@agx-hub/domain/ContextTag";
import * as Harness from "@agx-hub/domain/Harness";
import * as Client from "@agx-hub/domain/Client";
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
import * as ManagementInput from "./ManagementInput.ts";
import * as ManagementList from "./ManagementList.ts";
import * as ManagementTool from "./ManagementTool.ts";
import * as SelectionEngine from "./SelectionEngine.ts";

const decodeTags = Schema.decodeEffect(Resource.Tags);
const decodeClientName = Schema.decodeEffect(Client.ClientName);
const specToJson = ManagementInput.toSnakeJson(Resource.ResourceSpec);
const applyArguments = ManagementInput.argumentsOf(ManagementInput.ApplyParameters);

/**
 * The conditions a model wrote: `here` is this connection's path or remote, `harness:this` and `client:this` the
 * tags of this connection's harness and client.
 */
const conditionsFor = Effect.fn("ManagementApply.conditionsFor")(function* (
  context: ManagementTool.Context,
  when: ManagementInput.WhenInput | undefined,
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
  if (when === undefined) {
    return {};
  }
  if (when === "here") {
    if (Selection.Context.guards.Path(current)) {
      return { path: [Glob.escape(current.path)] };
    }
    if (remote !== undefined) {
      return { gitRemote: [ManagementInput.concreteRemote(remote)] };
    }
    return yield* McpError.toolError("hub_apply", 'when "here" needs a context set with hub_set_context');
  }
  const harness = context.selection.tags.find((tag) => ContextTag.keyOf(tag) === "harness");
  const tags = yield* Effect.forEach(ManagementInput.valuesOf(when.tags), (value) => {
    if (value === "harness:this") {
      return harness === undefined
        ? Effect.fail(McpError.toolError("hub_apply", "Cannot tell which harness this connection is"))
        : Effect.succeed(harness);
    }
    const tag = value === "client:this" ? ContextTag.ofClient(context.principal.client)[0] : value;
    return tag !== undefined && ManagementInput.isContextTag(tag)
      ? Effect.succeed(tag)
      : Effect.fail(McpError.toolError("hub_apply", `${value} is no context tag`));
  });
  const path = yield* Effect.forEach(ManagementInput.valuesOf(when.path), (value) =>
    value === "here" ? here("path") : Effect.succeed(value),
  );
  const gitRemote = yield* Effect.forEach(ManagementInput.valuesOf(when.git_remote), (value) =>
    value === "here" ? here("git_remote") : Effect.succeed(ManagementInput.remotePattern(value)),
  );
  return Rule.conditionsOf({ tags, path, gitRemote });
});

/** Targets as a model wrote them, none when left out. */
const itemsOf = (targets: ReadonlyArray<ManagementInput.TargetInput> | undefined) =>
  Effect.forEach(targets ?? [], ManagementInput.itemOf);

/**
 * Turns targets on, on request or off for an owner under conditions (`Configuration.setState`). No `at`: what an
 * agent asks for explicitly gets its rule, even where a broader rule has the same effect now.
 */
const toggle = (
  context: ManagementTool.Context,
  action: Rule.Action,
  targets: ReadonlyArray<Bundle.Item>,
  owner: Rule.Owner,
  when: Rule.Conditions,
  mode: Rule.CascadeMode | undefined,
) =>
  context.configuration.setState(context.member.membership, context.member.userId, {
    owner,
    when,
    action,
    targets,
    mode,
  });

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
          at === "client" ? { tags: ContextTag.ofClient(context.principal.client).slice(0, 1) } : {},
          undefined,
        ),
        (done) => done.rule,
      );

const runChange = Effect.fn("ManagementApply.runChange")(function* (
  context: ManagementTool.Context,
  change: ManagementInput.Change,
): Effect.fn.Return<Schema.JsonObject, ManagementTool.Failure> {
  const { configuration, credentials, clients, member, organizationId } = context;
  switch (change.op) {
    case "create_resource": {
      const spec = yield* ManagementInput.decodeSpec(change.spec);
      const baseCreate = {
        id: change.id,
        name: change.name,
        description: change.description ?? "",
        spec,
        tags: change.tags ?? [],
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
        tags: change.tags ?? current.tags,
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
    case "tag": {
      const current = yield* configuration.changeableResource(member, change.id);
      const dropped = new Set(change.remove ?? []);
      const tags = yield* decodeTags(
        [...new Set([...current.tags, ...(change.add ?? [])])].filter((tag) => !dropped.has(tag)),
      );
      const updated = yield* configuration.updateResourceAs(member, change.id, {
        name: current.name,
        description: current.description,
        spec: current.spec,
        tags,
      });
      return { op: change.op, id: updated.id, tags: [...updated.tags] };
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
      const done = yield* toggle(context, action, targets, owner, when, change.mode);
      return {
        op: change.op,
        targets: targets.map(ManagementInput.targetJson),
        owner: SelectionEngine.ownerLabel(owner, context.selection.teams),
        when: SelectionEngine.conditionsLabel(when) || "always",
        rule: done.rule,
        changed_rules: done.changed,
      };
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
        tags: change.tags ?? found.tags,
      });
      return { op: change.op, id: updated.id, name: updated.name, tags: [...updated.tags] };
    }
    case "delete_rule": {
      yield* configuration.removeRule(member.membership, member.userId, change.id);
      return { op: change.op, id: change.id };
    }
    case "update_rule": {
      const lists = {
        on: yield* itemsOf(change.on),
        offer: yield* itemsOf(change.offer),
        off: yield* itemsOf(change.off),
        removeTargets: yield* itemsOf(change.remove_targets),
        tighten: change.tighten ?? {},
      };
      const edit: Rule.EditRule =
        change.when === undefined ? lists : { ...lists, when: yield* conditionsFor(context, change.when) };
      const edited = yield* configuration.editRule(member.membership, member.userId, change.id, edit);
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
      const created = yield* configuration.createBundle(member.membership, {
        id: change.id,
        name: change.name,
        description: change.description ?? "",
        items: yield* ManagementInput.bundleItems(change.items),
      });
      return { op: change.op, id: created.id, items: created.items.map(ManagementInput.targetJson) };
    }
    case "update_bundle": {
      const current = (yield* configuration.listBundles(organizationId)).find((bundle) => bundle.id === change.id);
      if (current === undefined) {
        return yield* new Bundle.BundleNotFound({ bundleId: change.id });
      }
      const dropped = yield* ManagementInput.bundleItems(change.remove ?? []);
      const base = change.items === undefined ? current.items : yield* ManagementInput.bundleItems(change.items);
      const added = (yield* ManagementInput.bundleItems(change.add ?? [])).filter(
        (item) => !base.some((existing) => ManagementInput.sameItem(existing, item)),
      );
      const updated = yield* configuration.updateBundle(member.membership, change.id, {
        name: change.name ?? current.name,
        description: change.description ?? current.description,
        items: [...base, ...added].filter((item) => !dropped.some((gone) => ManagementInput.sameItem(gone, item))),
      });
      return { op: change.op, id: updated.id, items: updated.items.map(ManagementInput.targetJson) };
    }
    case "delete_bundle": {
      yield* configuration.removeBundle(member.membership, change.id);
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
      "- create_resource {id, name, description?, spec, tags?, organization?, enable?: me|client|none}; spec is " +
      '{"_tag":"Instructions","content":"…","order":500} (harnesses get instructions by order, lower first, each under a heading of its name: leave it out of content), ' +
      '{"_tag":"Prompt","arguments":[],"template":"…"} or {"_tag":"Skill","source_id":"…","skill_name":"…",' +
      '"served_name":"…"} (the name harnesses get the skill under; null is the skill\'s own); add MCP servers with ' +
      "hub_add_mcp_server. Instructions are no place for secrets: those go in credentials\n" +
      '- update_resource {id, name?, description?, spec? (only the fields to change: {"url":"…"}, ' +
      '{"policy":{"default":"allow","tools":{"delete_repo":"ask"}}}, {"order":100}, {"served_name":"teach-pstack"}), ' +
      "tags?}\n" +
      "- delete_resource {id} · tag {id, add?, remove?}\n" +
      "- enable / request / disable {target or targets: {resource|bundle|tag, connection?} or a list of them, owner?: me " +
      "(default)|team|org, team?, when?, mode?: enforce|default|optional (team, org; what enable turns on)}. An " +
      "owner keeps one rule per when and mode, with three lists of targets: on, offer (on request) and off. enable " +
      "puts the targets in on (making the rule if needed), request in offer, disable in off, each taking them out " +
      "of the other lists of the owner's rules with the same when. when is \"here\" (this connection's path or remote, " +
      "see hub_set_context) or {tags?, path?, git_remote?}, each one value or a list. tags are context tags: " +
      `harness:<${Harness.known.join("|")}|another harness> (harness:this), client:<slug> (client:this), the ` +
      "client's own tags, and request tags (project:foo); tags sharing a key (before :) match if any does, " +
      "different keys must all match, so [harness:codex, harness:opencode, work] is codex or opencode on a client " +
      'tagged work. path and git_remote: globs or "here", any may match. All given must hold; no when means always. ' +
      "Your own rules win over team and org ones; among them more conditions (each tag key one) win, then the " +
      "deeper path. " +
      "connection (with resource) picks which of your connections to a server it uses (default otherwise); a " +
      "server on with two connections is served twice, the second as <resource>-<connection>__<tool>. request puts " +
      "targets on request: listed, but used only once the user allows it (hub_request_access)\n" +
      "- update_client {client: this|name, name?, tags?}: rename a client of yours or set its tags\n" +
      "- update_rule {id, when?, on?, offer?, off?, remove_targets?, tighten?}: change one rule (IDs from hub_list " +
      "kind rule): on, offer and off put targets in that list (moving them from another), remove_targets takes " +
      "them out; a rule left without targets is deleted. tighten {<server resource>: {default: allow|ask|block, " +
      "tools: {<tool or pattern>: ask|block}}} makes calls to servers it turns on or offers stricter where it " +
      "applies, never looser; in a pattern * matches any characters (delete_*, *_write, *); a tool's own name wins, " +
      "then the longest pattern · delete_rule {id}\n" +
      "- share {id, with: me|team|org, team?, mode?}\n" +
      "- create_bundle {id, name, items: [{resource|bundle|tag}]} · update_bundle {id, items?|add?|remove?} · " +
      "delete_bundle {id}\n" +
      "- disconnect {id, connection?}: drop your connection (default unless named) to a server\n" +
      'Example: {"expected_revision":12,"changes":[{"op":"tag","id":"github","add":["work"]},' +
      '{"op":"enable","targets":[{"tag":"work"},{"resource":"linear"}],"when":{"tags":["client:this","harness:codex"]}}]}',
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
