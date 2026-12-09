import * as HubApi from "@agx-hub/domain/HubApi";
import * as Organization from "@agx-hub/domain/Organization";
import * as Session from "@agx-hub/domain/Session";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as HttpApiBuilder from "effect/http-api/HttpApiBuilder";
import * as Configuration from "./Configuration.ts";
import * as EventBus from "./EventBus.ts";
import * as Clients from "./Clients.ts";
import * as Organizations from "./Organizations.ts";
import * as Unexpected from "./Unexpected.ts";

/**
 * The signed-in user and the organization they act in on this request (`null` without one): clients created now
 * belong to it, so their credentials act in it.
 */
export const actor = Effect.map(Organizations.Organizations, (organizations) =>
  Effect.gen(function* () {
    const { user } = yield* Session.CurrentSession;
    const organization = yield* organizations.membership(user.id);
    return { userId: user.id, organizationId: Option.getOrNull(Option.map(organization, ({ id }) => id)) };
  }),
);

/** A client's tags, tool loading and manage permission change what its sessions are served. */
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
      }).pipe(Unexpected.orDie),
    );
  }),
);

const clients = HttpApiBuilder.group(HubApi.HubApi, "clients", (handlers) =>
  Effect.gen(function* () {
    const clients = yield* Clients.Clients;
    const current = yield* actor;
    const organizations = yield* Organizations.Organizations;
    const selectionChanged = changed(yield* EventBus.EventBus);
    const configuration = yield* Configuration.Configuration;
    const userId = Effect.map(Session.CurrentSession, ({ user }) => user.id);
    return handlers
      .handle("list", ({ query }) =>
        Effect.gen(function* () {
          const callerId = yield* userId;
          // One's own clients need no organization: the consent page lists them before the user joined one.
          if (query.userId === undefined || query.userId === callerId) {
            return yield* clients.list(callerId);
          }
          const membership = yield* organizations.membership(callerId);
          if (Option.isNone(membership)) {
            return yield* new Organization.NoOrganization({ message: "You belong to no organization yet" });
          }
          yield* configuration.checkActingFor(membership.value, callerId, query.userId);
          return yield* clients.list(query.userId);
        }).pipe(Unexpected.orDie),
      )
      .handle("create", ({ payload }) =>
        Effect.flatMap(current, ({ userId, organizationId }) => clients.create(userId, payload, organizationId)).pipe(
          Unexpected.orDie,
        ),
      )
      .handle("update", ({ params, payload }) =>
        Effect.flatMap(userId, (id) =>
          clients.update(id, params.clientId, payload).pipe(Effect.tap(() => selectionChanged(id))),
        ).pipe(Unexpected.orDie),
      )
      .handle("delete", ({ params }) =>
        Effect.flatMap(userId, (id) => clients.remove(id, params.clientId)).pipe(Unexpected.orDie),
      )
      .handle("createApiToken", ({ params, payload }) =>
        Effect.flatMap(userId, (id) => clients.createApiToken(id, params.clientId, payload)).pipe(Unexpected.orDie),
      )
      .handle("revokeApiToken", ({ params }) =>
        Effect.flatMap(userId, (id) => clients.revokeApiToken(id, params.clientId, params.tokenId)).pipe(
          Unexpected.orDie,
        ),
      )
      .handle("revokeOAuthGrant", ({ params }) =>
        Effect.flatMap(userId, (id) => clients.revokeOAuthGrant(id, params.clientId, params.oauthClientId)).pipe(
          Unexpected.orDie,
        ),
      );
  }),
);

/** The signed-in user's own things: who they are, and their clients with their credentials. */
export const layer = Layer.mergeAll(session, clients);
