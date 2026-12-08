import { HubApi, Organization, Session } from "@agx-hub/domain";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as HttpApiBuilder from "effect/http-api/HttpApiBuilder";
import * as ApiTokens from "./ApiTokens.ts";
import * as Configuration from "./Configuration.ts";
import * as EventBus from "./EventBus.ts";
import * as Machines from "./Machines.ts";
import * as Organizations from "./Organizations.ts";
import * as Database from "./Database.ts";

/**
 * The signed-in user and the organization they act in on this request (`null` without one): machines created now
 * belong to it, so the harness credentials bound to them act in it.
 */
export const actor = Effect.map(Organizations.Organizations, (organizations) =>
  Effect.gen(function* () {
    const { user } = yield* Session.CurrentSession;
    const organization = yield* organizations.membership(user.id);
    return { userId: user.id, organizationId: Option.getOrNull(Option.map(organization, ({ id }) => id)) };
  }),
);

/** Machine tags and a credential's tool loading change what the user's connections are served. */
const changed = (events: EventBus.EventBus["Service"]) => (userId: Session.UserId) =>
  events.publish(EventBus.Event.cases.SelectionChanged.make({ organizationId: null, userId }));

const session = HttpApiBuilder.group(HubApi.HubApi, "session", (handlers) =>
  Effect.gen(function* () {
    const organizations = yield* Organizations.Organizations;
    return handlers.handle("me", () =>
      Effect.gen(function* () {
        const { user } = yield* Session.CurrentSession;
        const organization = yield* organizations.membership(user.id);
        return { user, organization: Option.getOrNull(organization) };
      }).pipe(Database.orDie),
    );
  }),
);

const machines = HttpApiBuilder.group(HubApi.HubApi, "machines", (handlers) =>
  Effect.gen(function* () {
    const machines = yield* Machines.Machines;
    const current = yield* actor;
    const organizations = yield* Organizations.Organizations;
    const selectionChanged = changed(yield* EventBus.EventBus);
    const configuration = yield* Configuration.Configuration;
    const userId = Effect.map(Session.CurrentSession, ({ user }) => user.id);
    return handlers
      .handle("list", ({ query }) =>
        Effect.gen(function* () {
          const callerId = yield* userId;
          // One's own machines need no organization: the consent page lists them before the user joined one.
          if (query.userId === undefined || query.userId === callerId) {
            return yield* machines.list(callerId);
          }
          const membership = yield* organizations.membership(callerId);
          if (Option.isNone(membership)) {
            return yield* new Organization.NoOrganization({ message: "You belong to no organization yet" });
          }
          yield* configuration.checkActingFor(membership.value, callerId, query.userId);
          return yield* machines.list(query.userId);
        }).pipe(Database.orDie),
      )
      .handle("create", ({ payload }) =>
        Effect.flatMap(current, ({ userId, organizationId }) =>
          machines.create(userId, payload.name, organizationId),
        ).pipe(Database.orDie),
      )
      .handle("update", ({ params, payload }) =>
        Effect.flatMap(userId, (id) =>
          machines.update(id, params.machineId, payload).pipe(Effect.tap(() => selectionChanged(id))),
        ).pipe(Database.orDie),
      )
      .handle("delete", ({ params }) =>
        Effect.flatMap(userId, (id) => machines.remove(id, params.machineId)).pipe(Database.orDie),
      );
  }),
);

const tokens = HttpApiBuilder.group(HubApi.HubApi, "tokens", (handlers) =>
  Effect.gen(function* () {
    const tokens = yield* ApiTokens.ApiTokens;
    const selectionChanged = changed(yield* EventBus.EventBus);
    const current = yield* actor;
    const userId = Effect.map(Session.CurrentSession, ({ user }) => user.id);
    return handlers
      .handle("list", () => Effect.flatMap(userId, tokens.list).pipe(Database.orDie))
      .handle("create", ({ payload }) =>
        Effect.flatMap(current, ({ userId, organizationId }) => tokens.create(userId, payload, organizationId)).pipe(
          Database.orDie,
        ),
      )
      .handle("update", ({ params, payload }) =>
        Effect.flatMap(userId, (id) =>
          tokens.update(id, params.tokenId, payload).pipe(Effect.tap(() => selectionChanged(id))),
        ).pipe(Database.orDie),
      )
      .handle("revoke", ({ params }) =>
        Effect.flatMap(userId, (id) => tokens.revoke(id, params.tokenId)).pipe(Database.orDie),
      )
      .handle("grants", () => Effect.flatMap(userId, tokens.grants).pipe(Database.orDie))
      .handle("updateGrant", ({ params, payload }) =>
        Effect.flatMap(userId, (id) =>
          tokens
            .updateGrant(id, params.machineId, params.clientId, payload)
            .pipe(Effect.tap(() => selectionChanged(id))),
        ).pipe(Database.orDie),
      );
  }),
);

/** The signed-in user's own things: who they are, their machines and their API tokens. */
export const layer = Layer.mergeAll(session, machines, tokens);
