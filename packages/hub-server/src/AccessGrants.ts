/**
 * Grants: what the user allows when a session asks, and how it is applied.
 *
 * A resource on request (`Rule.Action` `request`) is turned on for a session that asks with `hub_request_access`:
 * through a form elicitation when the harness answers one inline, else through an access request on the Approvals
 * page. The user denies it, or grants it (`Approval.GrantKind`):
 *
 * - `session`: a grant kept with the session's context (`McpContexts.Grants`); no rule is written;
 * - `hours`: the same grant until it expires, and a rule of the user's turning the resource on in the current place
 *   (`placeOf`) that expires with it;
 * - `always`: the same, for good.
 *
 * Rule grants make it on for the user's future sessions there too; the session grant makes it on now even where a more
 * specific rule keeps it on request. An `ask` tool's approval is once, or for the session (a tool grant): rules only
 * tighten, so allowing a tool for good means changing the server's own policy.
 *
 * Every grant announces the session's context changed, so its harness is told `tools/list_changed`; since not every
 * harness lists again mid-session, a server granted to a session is also reachable through `hub_call_tool`.
 */
import * as Bundle from "@agx-hub/domain/Bundle";
import * as ContextTag from "@agx-hub/domain/ContextTag";
import * as Resource from "@agx-hub/domain/Resource";
import * as Rule from "@agx-hub/domain/Rule";
import * as Selection from "@agx-hub/domain/Selection";
import * as Approval from "@agx-hub/domain/Approval";
import type * as Session from "@agx-hub/domain/Session";
import * as McpError from "@agx-hub/mcp/McpError";
import * as McpSchema from "@agx-hub/mcp/McpSchema";
import * as McpServer from "@agx-hub/mcp/McpServer";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Glob from "effect/Glob";
import * as Layer from "effect/Layer";
import * as Match from "effect/Match";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import * as AuthConfig from "./AuthConfig.ts";
import * as Configuration from "./Configuration.ts";
import * as EventBus from "./EventBus.ts";
import type * as HarnessAuth from "./HarnessAuth.ts";
import * as McpContexts from "./McpContexts.ts";
import * as SelectionEngine from "./SelectionEngine.ts";
import * as Approvals from "./Approvals.ts";
import type * as Database from "./Database.ts";
import type * as MemberAccess from "./MemberAccess.ts";

type Failure = Database.Failure;

/**
 * The current place of a context, where `hours` and `always` grants turn something on: the same place My setup's
 * switches use by default, its most specific: the project (path or Git remote), else the client.
 */
export const placeOf = (context: Selection.Context, clientSlug: string): Rule.Conditions =>
  Selection.Context.match(context, {
    // Conditions hold globs; the place is this path or remote alone, whatever `[` or `*` it has.
    Path: ({ path }) => Rule.conditionsOf({ path: [Glob.escape(path)] }),
    GitRemote: ({ gitRemote }) =>
      Rule.conditionsOf({ gitRemote: [Glob.escape(SelectionEngine.normalizeGitRemote(gitRemote))] }),
    None: () => {
      return Rule.conditionsOf({ tags: [ContextTag.client(clientSlug)] });
    },
  });

/** A place in words: `in /work/api`, `on laptop`, `everywhere`. */
export const placeLabel = (place: Rule.Conditions): string =>
  place.path !== undefined
    ? `in ${place.path.join(", ")}`
    : place.gitRemote !== undefined
      ? `in ${place.gitRemote.join(", ")}`
      : place.tags !== undefined
        ? `on ${place.tags.map((tag) => tag.replace(/^client:/, "")).join(", ")}`
        : "everywhere";

/** A resource granted to one session. */
export interface Grant {
  readonly member: MemberAccess.Member;
  /** The session's context key. */
  readonly key: McpContexts.Key;
  readonly resourceId: Resource.ResourceId;
  readonly connection: Resource.ConnectionName;
  readonly kind: "session" | "hours" | "always";
  /** For `hours`. */
  readonly hours: number | null;
  readonly place: Rule.Conditions;
}

export class AccessGrants extends Context.Service<
  AccessGrants,
  {
    /** Turns a resource on for a session, and for `hours` and `always` writes the user's rule. */
    readonly grant: (grant: Grant) => Effect.Effect<void, Configuration.RuleError | Failure>;
    /** Lets an `ask` tool of a server run without asking for the rest of the session. */
    readonly allowTool: (
      key: McpContexts.Key,
      resourceId: Resource.ResourceId,
      tool: string,
    ) => Effect.Effect<void, Failure>;
    /** Records the user's decision on an approval from the web app, and applies what it grants. */
    readonly decide: (
      member: MemberAccess.Member,
      approvalId: Approval.ApprovalId,
      decision: Approval.Decision,
    ) => Effect.Effect<
      Approval.Approval,
      Approval.ApprovalNotFound | Session.InvalidRequest | Configuration.RuleError | Failure
    >;
    /** The `hub_request_access` tool for a session whose selection has resources on request. */
    readonly requestTool: (session: RequestSession) => McpServer.Tool<never>;
  }
>()("@agx-hub/server/AccessGrants") {}

/** What `hub_request_access` acts for. */
export interface RequestSession {
  readonly principal: HarnessAuth.Principal;
  readonly member: MemberAccess.Member;
  readonly key: McpContexts.Key;
  readonly selection: Selection.Selection;
}

/** Every resource on request in a selection, with the connections it is on request with. */
export const requestableOf = (
  selection: Selection.Selection,
): ReadonlyArray<{ readonly entry: Selection.Entry; readonly connections: ReadonlyArray<Resource.ConnectionName> }> =>
  [...selection.selected, ...selection.requestable].flatMap((entry) =>
    entry.requestable.length === 0 ? [] : [{ entry, connections: entry.requestable }],
  );

/** The server instructions part that tells the harness what it may ask for; `undefined` when nothing is on request. */
export const instructionsOf = (selection: Selection.Selection): string | undefined => {
  const lines = requestableOf(selection).map(({ entry, connections }) => {
    const { resource } = entry;
    const named = connections.filter((connection) => connection !== Resource.defaultConnection);
    const via = named.length === 0 ? "" : ` (connection ${named.join(", ")})`;
    const description = resource.description.trim() === "" ? "" : `: ${resource.description.trim()}`;
    return `- ${resource.id}${via}, ${kindLabel(Resource.kindOf(resource.spec))} "${resource.name}"${description}`;
  });
  return lines.length === 0
    ? undefined
    : [
        "These are available on request: none of their tools or content is served until the user allows it. " +
          "To use one, call hub_request_access with its ID and why you need it; once allowed, an MCP server's tools " +
          "are listed (and callable through hub_call_tool even before your tool list refreshes).",
        ...lines,
      ].join("\n");
};

const kindLabel = (kind: Resource.ResourceKind): string =>
  ({ mcp_server: "MCP server", skill: "skill", instructions: "instructions", prompt: "prompt" })[kind];

const RequestParameters = Schema.Struct({
  resource: Schema.String.annotate({
    description: "The ID of a resource on request, as the server instructions list it",
  }),
  connection: Schema.optionalKey(
    Schema.String.annotate({ description: "Which connection of an MCP server, when it is on request with several" }),
  ),
  reason: Schema.Trimmed.check(Schema.isMinLength(1), Schema.isMaxLength(1000)).annotate({
    description: "Why you need it, in a sentence the user reads",
  }),
});

const requestElicitation = "access";
const defaultHours = 8;
const accessForm: McpSchema.JsonSchemaObject = {
  type: "object",
  properties: {
    grant: {
      type: "string",
      title: "Allow",
      enum: ["deny", "session", "hours", "always"],
      enumNames: ["Deny", "For this session", "For some hours, here", "Always, here"],
      default: "session",
    },
    hours: {
      type: "integer",
      title: "Hours (for some hours)",
      minimum: 1,
      maximum: Approval.maxGrantHours,
      default: defaultHours,
    },
  },
  required: ["grant"],
};
/** As for `ask` calls, an answer must fit the form exactly (see `Approvals`). */
const decodeAccessAnswer = Schema.decodeUnknownOption(
  Schema.Struct({
    grant: Schema.Literals(["deny", "session", "hours", "always"]),
    hours: Schema.optionalKey(Approval.GrantHours),
  }),
  { onExcessProperty: "error" },
);

const text = (value: string): McpSchema.CallToolResult => ({ content: [McpSchema.text(value)] });

const refuse = (message: string) => Effect.fail(McpError.toolError("hub_request_access", message));

/** How long and where a grant allows something, in words. */
const grantedFor = (kind: Grant["kind"], hours: number | null, place: Rule.Conditions): string =>
  Match.value(kind).pipe(
    Match.when("session", () => "for this session"),
    Match.when("hours", () => `for ${hours ?? defaultHours} hours ${placeLabel(place)}`),
    Match.when("always", () => `from now on ${placeLabel(place)}`),
    Match.exhaustive,
  );

export const make = Effect.fn("AccessGrants.make")(function* () {
  const sql = yield* SqlClient.SqlClient;
  const configuration = yield* Configuration.Configuration;
  const contexts = yield* McpContexts.McpContexts;
  const approvals = yield* Approvals.Approvals;
  const events = yield* EventBus.EventBus;
  const origin = (yield* AuthConfig.AuthConfig).publicUrl.origin;

  const changed = (key: McpContexts.Key) => events.publish(EventBus.Event.cases.ContextChanged.make({ context: key }));

  /** The session's grant and the user's rule commit together, then the session lists again. */
  const grant = Effect.fn("AccessGrants.grant")(function* (grant: Grant) {
    const now = yield* DateTime.now;
    const expiresAt = grant.kind === "hours" ? DateTime.add(now, { hours: grant.hours ?? defaultHours }) : null;
    yield* sql.withTransaction(
      Effect.gen(function* () {
        yield* contexts.grant(grant.key, {
          resources: [{ resourceId: grant.resourceId, connection: grant.connection, expiresAt }],
          tools: [],
        });
        if (grant.kind !== "session") {
          yield* configuration
            .setState(grant.member.membership, grant.member.userId, {
              owner: Rule.Owner.cases.User.make({}),
              when: grant.place,
              action: "add",
              targets: [
                Bundle.Item.cases.Resource.make(
                  grant.connection === Resource.defaultConnection
                    ? { resourceId: grant.resourceId }
                    : { resourceId: grant.resourceId, connection: grant.connection },
                ),
              ],
              expiresAt,
            })
            .pipe(Effect.catchTag("ClientNotFound", Effect.die));
        }
      }),
    );
    yield* changed(grant.key);
  });

  const allowTool = Effect.fn("AccessGrants.allowTool")(function* (
    key: McpContexts.Key,
    resourceId: Resource.ResourceId,
    tool: string,
  ) {
    yield* contexts.grant(key, { resources: [], tools: [{ resourceId, tool }] });
    yield* changed(key);
  });

  const applyDecision = Effect.fn("AccessGrants.applyDecision")(function* (
    member: MemberAccess.Member,
    approvalId: Approval.ApprovalId,
    decision: Approval.Decision,
  ) {
    const decided = yield* approvals.decide(member, approvalId, decision);
    const { approval, contextId } = decided;
    if (approval.status !== "approved" || contextId === null || approval.resourceId === null) {
      return approval;
    }
    // The session that asked; gone with its credential, there is nothing left to grant to.
    const found = yield* contexts.keyOfId(contextId);
    if (Option.isNone(found)) {
      return approval;
    }
    const contextKey = found.value;
    if (approval.kind === "call") {
      if (approval.grant === "session") {
        yield* allowTool(contextKey, approval.resourceId, approval.tool);
      }
      return approval;
    }
    const kind = approval.grant;
    if (kind === "session" || kind === "hours" || kind === "always") {
      yield* grant({
        member,
        key: contextKey,
        resourceId: approval.resourceId,
        connection: approval.connection ?? Resource.defaultConnection,
        kind,
        hours: decided.hours,
        place: approval.place ?? {},
      });
    }
    return approval;
  });

  /** Records the decision and applies its grant; then a call waiting for it, on whichever replica, goes on. */
  const decide = Effect.fn("AccessGrants.decide")(function* (
    member: MemberAccess.Member,
    approvalId: Approval.ApprovalId,
    decision: Approval.Decision,
  ) {
    const approval = yield* applyDecision(member, approvalId, decision);
    yield* events.publish(EventBus.Event.cases.ApprovalDecided.make({ approvalId }));
    return approval;
  });

  const requestTool = (session: RequestSession): McpServer.Tool<never> => {
    const { principal, member, key, selection } = session;
    const requestable = requestableOf(selection);
    const place = placeOf(selection.context, principal.client.slug);
    return McpServer.tool({
      name: "hub_request_access",
      title: "Request access",
      description:
        "Asks the user to turn on a resource that is on request here (the server instructions list them: " +
        requestable.map(({ entry }) => entry.resource.id).join(", ") +
        "). Pass its ID and why you need it. Answers whether it was allowed; if the user decides in agx hub's web " +
        "app, it waits a few minutes for them, then answers a link for them, and the resource turns on once they " +
        "allow it.",
      parameters: RequestParameters,
      handler: (params, call) =>
        Effect.gen(function* () {
          const onAlready = [...selection.selected].find(
            (entry) =>
              entry.resource.id === params.resource &&
              entry.connections.includes(params.connection ?? Resource.defaultConnection),
          );
          const found = requestable.find(({ entry }) => entry.resource.id === params.resource);
          if (found === undefined) {
            return onAlready === undefined
              ? yield* refuse(`${params.resource} is not on request here; see the server instructions for what is`)
              : text(`${onAlready.resource.name} is on already.`);
          }
          const connection = params.connection ?? found.connections[0] ?? Resource.defaultConnection;
          if (!found.connections.includes(connection)) {
            return yield* refuse(
              `${found.entry.resource.id} is on request with ${found.connections.join(", ")}, not ${connection}`,
            );
          }
          const resource = found.entry.resource;
          // Once on, the connection is served as `Selection.Entry` orders them: `default` first, under the ID.
          const first = SelectionEngine.defaultFirst([...found.entry.connections, connection])[0];
          const served = first === connection ? resource.id : `${resource.id}-${connection}`;
          const allowed = (how: string) =>
            text(
              `The user allowed ${resource.name} ${how}.` +
                (Resource.ResourceSpec.guards.McpServer(resource.spec)
                  ? ` Its tools are listed as ${served}__<tool> once your tool list refreshes; call them through ` +
                    `hub_call_tool with server ${served} meanwhile.`
                  : ""),
            );
          const granted = (kind: Grant["kind"], hours: number | null) =>
            Effect.as(
              grant({ member, key, resourceId: resource.id, connection, kind, hours, place }),
              allowed(grantedFor(kind, hours, place)),
            );

          const answer = call.canElicit ? call.elicited(requestElicitation) : Option.none<McpServer.Elicited>();
          if (call.canElicit && Option.isNone(answer)) {
            return new McpServer.InputRequired({
              elicitations: {
                [requestElicitation]: {
                  message:
                    `Your agent on ${principal.client.name} asks for ${kindLabel(Resource.kindOf(resource.spec))} ` +
                    `${resource.name}${connection === Resource.defaultConnection ? "" : ` (${connection})`}:\n\n` +
                    `${params.reason}\n\n"Some hours" and "always" turn it on for you ${placeLabel(place)}.`,
                  requestedSchema: accessForm,
                },
              },
            });
          }
          // A dismissed form is no answer: the client may not have shown it, so the web app asks instead.
          if (Option.isSome(answer) && answer.value.action !== "cancel") {
            if (answer.value.action === "decline") {
              return yield* refuse("The user declined access");
            }
            const decided = decodeAccessAnswer(answer.value.content);
            if (Option.isNone(decided)) {
              return yield* refuse(
                "The answer does not fit the form agx hub asked with, so nothing was allowed. Call again to be asked again.",
              );
            }
            const choice = decided.value.grant;
            return choice === "deny"
              ? yield* refuse(`The user denied access to ${resource.name}`)
              : yield* granted(choice, choice === "hours" ? (decided.value.hours ?? defaultHours) : null);
          }

          const approvalId = yield* approvals.requestAccess({
            organizationId: member.membership.id,
            userId: member.userId,
            clientId: principal.client.id,
            resourceId: resource.id,
            connection,
            reason: params.reason,
            place,
            contextId: yield* contexts.ensure(key),
          });
          const url = `${origin}/approvals?id=${approvalId}`;
          // Deciding applies the grant (`decide`); the call only answers what was decided.
          const waited = yield* Approvals.waitForApproval(approvals, call, approvalId, url);
          if (Option.isSome(waited)) {
            const { status, grant: kind } = waited.value;
            if (status === "denied") {
              return yield* refuse(`The user denied access to ${resource.name}`);
            }
            if (status === "approved" && (kind === "session" || kind === "hours" || kind === "always")) {
              return allowed(kind === "hours" ? `for some hours ${placeLabel(place)}` : grantedFor(kind, null, place));
            }
          }
          return text(
            `Asked the user for ${resource.name}. They decide at ${url}: give them ` +
              `this link. Once they allow it, agx hub signals tools/list_changed` +
              (Resource.ResourceSpec.guards.McpServer(resource.spec)
                ? ` and its tools can be called through hub_call_tool with server ${served}`
                : "") +
              `; call hub_request_access again to see whether they have decided.`,
          );
        }).pipe(
          Effect.catchTags({
            SqlError: Effect.die,
            SchemaError: Effect.die,
            Forbidden: Effect.die,
            InvalidRequest: Effect.die,
            MemberNotFound: Effect.die,
            ResourceNotFound: Effect.die,
            BundleNotFound: Effect.die,
            TeamNotFound: Effect.die,
          }),
        ),
    });
  };

  return AccessGrants.of({ grant, allowTool, decide, requestTool });
});

export const layer: Layer.Layer<
  AccessGrants,
  never,
  | Configuration.Configuration
  | McpContexts.McpContexts
  | Approvals.Approvals
  | EventBus.EventBus
  | AuthConfig.AuthConfig
  | SqlClient.SqlClient
> = Layer.effect(AccessGrants, make());
