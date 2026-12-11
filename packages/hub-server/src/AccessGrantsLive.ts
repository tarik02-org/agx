import * as Audit from "@agx-hub/domain/Audit";
import * as Bundle from "@agx-hub/domain/Bundle";
import * as Resource from "@agx-hub/domain/Resource";
import * as Rule from "@agx-hub/domain/Rule";
import type * as Selection from "@agx-hub/domain/Selection";
import * as Approval from "@agx-hub/domain/Approval";
import * as McpError from "@agx-hub/mcp/McpError";
import * as McpSchema from "@agx-hub/mcp/McpSchema";
import * as McpServer from "@agx-hub/mcp/McpServer";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Match from "effect/Match";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import type * as Types from "effect/Types";
import * as AuthConfig from "./AuthConfig.ts";
import * as BackgroundCallStore from "./BackgroundCallStore.ts";
import * as BackgroundCalls from "./BackgroundCalls.ts";
import * as Configuration from "./Configuration.ts";
import * as EventBus from "./EventBus.ts";
import * as McpContexts from "./McpContexts.ts";
import * as SelectionEngine from "./SelectionEngine.ts";
import * as Approvals from "./Approvals.ts";
import * as Transactions from "./Transactions.ts";
import * as Unexpected from "./Unexpected.ts";
import type * as MemberAccess from "./MemberAccess.ts";
import { AccessGrants, kindLabel, placeOf, requestableOf } from "./AccessGrants.ts";
import type { Grant, RequestSession } from "./AccessGrants.ts";

/** A place in words: `in /work/api`, `on laptop`, `everywhere`. */
export const placeLabel = (place: Rule.Conditions): string =>
  place.path !== undefined
    ? `in ${place.path.join(", ")}`
    : place.gitRemote !== undefined
      ? `in ${place.gitRemote.join(", ")}`
      : place.signals !== undefined
        ? `on ${place.signals.map((signal) => signal.replace(/^client:/, "")).join(", ")}`
        : "everywhere";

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

export const grantedMessage = (
  resourceName: string,
  resourceKind: Resource.ResourceKind,
  served: string,
  how: string,
): string =>
  `The user allowed ${resourceName} ${how}.` +
  (resourceKind === "mcp_server"
    ? ` Its tools are listed as ${served}__<tool> once your tool list refreshes; call them through ` +
      `hub_call_tool with server ${served} meanwhile.`
    : "");

/** How long and where a grant allows something, in words. */
export const grantedFor = (kind: Grant["kind"], hours: number | null, place: Rule.Conditions): string =>
  Match.value(kind).pipe(
    Match.when("session", () => "for this session"),
    Match.when("hours", () => `for ${hours ?? defaultHours} hours ${placeLabel(place)}`),
    Match.when("always", () => `from now on ${placeLabel(place)}`),
    Match.exhaustive,
  );

export const makeAccessGrants = Effect.fn("makeAccessGrants")(function* () {
  const transactions = yield* Transactions.Transactions;
  const configuration = yield* Configuration.Configuration;
  const contexts = yield* McpContexts.McpContexts;
  const approvals = yield* Approvals.Approvals;
  const backgroundCalls = yield* BackgroundCalls.BackgroundCalls;
  const callStore = yield* BackgroundCallStore.BackgroundCallStore;
  const events = yield* EventBus.EventBus;
  const origin = (yield* AuthConfig.AuthConfig).publicUrl.origin;

  const changed = (key: McpContexts.Key) => events.publish(EventBus.Event.cases.ContextChanged.make({ context: key }));

  /** The session's grant and the user's rule commit together, then the session lists again. */
  const grant = Effect.fn("AccessGrants.grant")(function* (grant: Grant) {
    const now = yield* DateTime.now;
    const expiresAt = grant.kind === "hours" ? DateTime.add(now, { hours: grant.hours ?? defaultHours }) : null;
    yield* transactions.run(
      Effect.gen(function* () {
        yield* contexts.grant(grant.key, {
          resources: [{ resourceId: grant.resourceId, connection: grant.connection, expiresAt }],
          tools: [],
        });
        if (grant.kind !== "session") {
          const stateRequest: Types.Mutable<Selection.SetState> = {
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
            kind: "grant",
            expiresAt,
          };
          if (grant.reason !== undefined) {
            stateRequest.description = grant.reason;
          }
          yield* (
            configuration
              .setState(grant.member.membership, grant.member.userId, stateRequest)
              // The targets name a resource, no client.
              .pipe(Effect.catchTag("ClientNotFound", Effect.die))
          );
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
        reason: approval.reason ?? undefined,
      });
    }
    return approval;
  });

  /**
   * Settles background calls that do not need deferred execution right on decision: denied calls (of any kind) and
   * approved access requests (whose grant `applyDecision` just applied). Approved upstream/management calls are
   * claimed and executed by `BackgroundCallWorker` on `ApprovalDecided`.
   */
  const settleImmediate = Effect.fn("AccessGrants.settleImmediate")(function* (
    approval: Approval.Approval,
    hours: number | null,
  ) {
    const pending = yield* callStore.findPendingByApproval(approval.id);
    if (pending.length === 0) {
      return;
    }
    if (approval.status === "denied") {
      for (const call of pending) {
        const message =
          call.kind === "access"
            ? `The user denied access to ${approval.serverName}`
            : `The user denied the call of ${call.tool}`;
        yield* backgroundCalls.settle({ callId: call.id, status: "denied", error: message });
      }
      return;
    }
    if (approval.status === "approved" && approval.kind === "access") {
      const kind = approval.grant;
      if (kind !== "session" && kind !== "hours" && kind !== "always") {
        return;
      }
      for (const call of pending) {
        if (call.sealedPayload === null) {
          continue;
        }
        const payload = yield* backgroundCalls.openPayload(call.id, call.sealedPayload);
        if (BackgroundCalls.DeferredPayload.guards.Access(payload)) {
          const how = grantedFor(kind, hours, payload.place);
          yield* backgroundCalls.settle({
            callId: call.id,
            status: "completed",
            result: text(grantedMessage(payload.resourceName, payload.resourceKind, payload.served, how)),
          });
        }
      }
    }
  });

  /** Records the decision and applies its grant; then a call waiting for it, on whichever replica, goes on. */
  const decide = Effect.fn("AccessGrants.decide")(function* (
    member: MemberAccess.Member,
    approvalId: Approval.ApprovalId,
    decision: Approval.Decision,
  ) {
    const approval = yield* applyDecision(member, approvalId, decision);
    yield* settleImmediate(approval, decision.grant === "hours" ? (decision.hours ?? null) : null);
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
            if (onAlready === undefined) {
              return yield* refuse(
                `${params.resource} is not on request here; see the server instructions for what is`,
              );
            }
            const already = text(`${onAlready.resource.name} is on already.`);
            if (session.background === true) {
              return yield* backgroundCalls
                .startRunning(
                  {
                    organizationId: member.membership.id,
                    userId: member.userId,
                    clientId: principal.client.id,
                    contextKey: key,
                    kind: "access",
                    server: Audit.hubServer,
                    resourceId: onAlready.resource.id,
                    connectionName:
                      params.connection === undefined ? null : Resource.ConnectionName.make(params.connection),
                    tool: "hub_request_access",
                  },
                  Effect.succeed(already),
                )
                .pipe(Effect.catchTag("CallLimitExceeded", (error) => refuse(error.message)));
            }
            return already;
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
            text(grantedMessage(resource.name, Resource.kindOf(resource.spec), served, how));
          const granted = (kind: Grant["kind"], hours: number | null) =>
            Effect.as(
              grant({ member, key, resourceId: resource.id, connection, kind, hours, place, reason: params.reason }),
              allowed(grantedFor(kind, hours, place)),
            );

          const canElicit = session.background === true ? false : call.canElicit;
          const answer = canElicit ? call.elicited(requestElicitation) : Option.none<McpServer.Elicited>();
          if (canElicit && Option.isNone(answer)) {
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

          const contextId = yield* contexts.ensure(key);
          const approvalId = yield* approvals.requestAccess({
            organizationId: member.membership.id,
            userId: member.userId,
            clientId: principal.client.id,
            resourceId: resource.id,
            connection,
            reason: params.reason,
            place,
            contextId,
          });
          const url = `${origin}/approvals?id=${approvalId}`;
          // Deciding applies the grant (`decide`); the call only answers what was decided.
          return yield* backgroundCalls.withApprovalWait((remaining) =>
            Effect.gen(function* () {
              const maxWait = session.background === true ? Duration.zero : remaining;
              const waited = yield* Approvals.waitForApproval(approvals, call, approvalId, url, maxWait);
              if (Option.isSome(waited)) {
                const { status, grant: kind } = waited.value;
                if (status === "denied") {
                  return yield* refuse(`The user denied access to ${resource.name}`);
                }
                if (status === "approved" && (kind === "session" || kind === "hours" || kind === "always")) {
                  return [
                    true,
                    allowed(kind === "hours" ? `for some hours ${placeLabel(place)}` : grantedFor(kind, null, place)),
                  ] as const;
                }
              }
              const state = yield* approvals.findState(approvalId);
              const fallbackExpiry = DateTime.add(DateTime.toUtc(DateTime.makeUnsafe(yield* Clock.currentTimeMillis)), {
                hours: 24,
              });
              const expiresAt = Option.match(state, { onNone: () => fallbackExpiry, onSome: (row) => row.expiresAt });
              const detached = yield* backgroundCalls
                .registerPendingApproval({
                  organizationId: member.membership.id,
                  userId: member.userId,
                  clientId: principal.client.id,
                  contextKey: key,
                  contextId,
                  approvalId,
                  kind: "access",
                  server: Audit.hubServer,
                  resourceId: resource.id,
                  connectionName: connection,
                  tool: "hub_request_access",
                  expiresAt,
                  payload: BackgroundCalls.DeferredPayload.cases.Access.make({
                    resourceName: resource.name,
                    resourceKind: Resource.kindOf(resource.spec),
                    served,
                    place,
                  }),
                })
                .pipe(
                  Effect.catchTags({
                    CallLimitExceeded: (error) => refuse(error.message),
                    CallAlreadySettled: (error) => refuse(error.message),
                  }),
                );
              return [true, detached] as const;
            }),
          );
        }).pipe(
          // The member's own rule, for a resource their selection offers on request: the configuration's refusals are for
          // rules a member may not write, which this is not.
          Effect.catchTags({
            Forbidden: Effect.die,
            InvalidRequest: Effect.die,
            MemberNotFound: Effect.die,
            ResourceNotFound: Effect.die,
            BundleNotFound: Effect.die,
            NamedContextNotFound: Effect.die,
            TeamNotFound: Effect.die,
          }),
          Unexpected.orDie,
        ),
    });
  };

  return AccessGrants.of({ grant, allowTool, decide, requestTool });
});

export const AccessGrantsLive: Layer.Layer<
  AccessGrants,
  never,
  | Configuration.Configuration
  | McpContexts.McpContexts
  | Approvals.Approvals
  | BackgroundCalls.BackgroundCalls
  | BackgroundCallStore.BackgroundCallStore
  | EventBus.EventBus
  | AuthConfig.AuthConfig
  | Transactions.Transactions
> = Layer.effect(AccessGrants, makeAccessGrants());
