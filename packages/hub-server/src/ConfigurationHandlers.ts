import * as HubApi from "@agx-hub/domain/HubApi";
import * as Organization from "@agx-hub/domain/Organization";
import * as Session from "@agx-hub/domain/Session";
import * as Team from "@agx-hub/domain/Team";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpApiBuilder from "effect/http-api/HttpApiBuilder";
import * as Auth from "./Auth.ts";
import * as Configuration from "./Configuration.ts";
import * as EventBus from "./EventBus.ts";
import * as Organizations from "./Organizations.ts";
import * as Unexpected from "./Unexpected.ts";
import * as MemberAccess from "./MemberAccess.ts";

/**
 * `member`: the signed-in user and their organization, or `NoOrganization`; `manager`: the same, only for owners and
 * admins.
 */
export const access = Effect.gen(function* () {
  const organizations = yield* Organizations.Organizations;
  const member = Effect.gen(function* () {
    const { user } = yield* Session.CurrentSession;
    const found = yield* organizations.membership(user.id);
    if (Option.isNone(found)) {
      return yield* new Organization.NoOrganization({ message: "You belong to no organization yet" });
    }
    return { user, membership: found.value };
  });
  const manager = Effect.gen(function* () {
    const found = yield* member;
    if (!MemberAccess.isManager(found.membership)) {
      return yield* new Session.Forbidden({
        message: "Only owners and admins change the organization's configuration",
      });
    }
    return found;
  });
  return { member, manager };
});

const resources = HttpApiBuilder.group(HubApi.HubApi, "resources", (handlers) =>
  Effect.gen(function* () {
    const { member } = yield* access;
    const configuration = yield* Configuration.Configuration;
    const asMember = Effect.map(member, ({ user, membership }): MemberAccess.Member => ({
      userId: user.id,
      membership,
    }));
    return handlers
      .handle("list", () => Effect.flatMap(asMember, configuration.visibleResources).pipe(Unexpected.orDie))
      .handle("create", ({ payload }) =>
        Effect.flatMap(asMember, (found) => configuration.createResourceAs(found, payload)).pipe(Unexpected.orDie),
      )
      .handle("update", ({ params, payload }) =>
        Effect.flatMap(asMember, (found) => configuration.updateResourceAs(found, params.resourceId, payload)).pipe(
          Unexpected.orDie,
        ),
      )
      .handle("delete", ({ params }) =>
        Effect.flatMap(asMember, (found) => configuration.removeResourceAs(found, params.resourceId)).pipe(
          Unexpected.orDie,
        ),
      )
      .handle("share", ({ params, payload }) =>
        Effect.flatMap(member, ({ user, membership }) =>
          configuration.shareResource(membership, user.id, params.resourceId, payload),
        ).pipe(Unexpected.orDie),
      )
      .handle("history", ({ params }) =>
        Effect.flatMap(asMember, (found) => configuration.instructionHistory(found, params.resourceId)).pipe(
          Unexpected.orDie,
        ),
      )
      .handle("rollback", ({ params, payload }) =>
        Effect.flatMap(asMember, (found) => configuration.rollbackInstruction(found, params.resourceId, payload)).pipe(
          Unexpected.orDie,
        ),
      );
  }),
);

const bundles = HttpApiBuilder.group(HubApi.HubApi, "bundles", (handlers) =>
  Effect.gen(function* () {
    const { member } = yield* access;
    const configuration = yield* Configuration.Configuration;
    const asMember = Effect.map(member, ({ user, membership }): MemberAccess.Member => ({
      userId: user.id,
      membership,
    }));
    return handlers
      .handle("list", () => Effect.flatMap(asMember, configuration.visibleBundles).pipe(Unexpected.orDie))
      .handle("create", ({ payload }) =>
        Effect.flatMap(asMember, (found) => configuration.createBundle(found, payload)).pipe(Unexpected.orDie),
      )
      .handle("update", ({ params, payload }) =>
        Effect.flatMap(asMember, (found) => configuration.updateBundle(found, params.bundleId, payload)).pipe(
          Unexpected.orDie,
        ),
      )
      .handle("delete", ({ params }) =>
        Effect.flatMap(asMember, (found) => configuration.removeBundle(found, params.bundleId)).pipe(Unexpected.orDie),
      );
  }),
);

const contexts = HttpApiBuilder.group(HubApi.HubApi, "contexts", (handlers) =>
  Effect.gen(function* () {
    const { member } = yield* access;
    const configuration = yield* Configuration.Configuration;
    const asMember = Effect.map(member, ({ user, membership }): MemberAccess.Member => ({
      userId: user.id,
      membership,
    }));
    return handlers
      .handle("list", () => Effect.flatMap(asMember, configuration.visibleContexts).pipe(Unexpected.orDie))
      .handle("create", ({ payload }) =>
        Effect.flatMap(asMember, (found) => configuration.createContext(found, payload)).pipe(Unexpected.orDie),
      )
      .handle("update", ({ params, payload }) =>
        Effect.flatMap(asMember, (found) => configuration.updateContext(found, params.contextId, payload)).pipe(
          Unexpected.orDie,
        ),
      )
      .handle("delete", ({ params }) =>
        Effect.flatMap(asMember, (found) => configuration.removeContext(found, params.contextId)).pipe(
          Unexpected.orDie,
        ),
      );
  }),
);

const rules = HttpApiBuilder.group(HubApi.HubApi, "rules", (handlers) =>
  Effect.gen(function* () {
    const { member } = yield* access;
    const configuration = yield* Configuration.Configuration;
    return handlers
      .handle("list", () =>
        Effect.gen(function* () {
          const { user, membership } = yield* member;
          const found = yield* configuration.listRules(membership.id, user.id);
          return found.map(({ seq: _seq, ...rule }) => rule);
        }).pipe(Unexpected.orDie),
      )
      .handle("people", () =>
        Effect.gen(function* () {
          const { membership } = yield* member;
          const found = yield* configuration.listPeopleRules(membership);
          return found.map(({ seq: _seq, ...rule }) => rule);
        }).pipe(Unexpected.orDie),
      )
      .handle("create", ({ payload }) =>
        Effect.flatMap(member, ({ user, membership }) => configuration.createRule(membership, user.id, payload)).pipe(
          Unexpected.orDie,
        ),
      )
      .handle("update", ({ params, payload }) =>
        Effect.flatMap(member, ({ user, membership }) =>
          configuration.updateRule(membership, user.id, params.ruleId, payload),
        ).pipe(Unexpected.orDie),
      )
      .handle("edit", ({ params, payload }) =>
        Effect.flatMap(member, ({ user, membership }) =>
          configuration.editRule(membership, user.id, params.ruleId, payload),
        ).pipe(Unexpected.orDie),
      )
      .handle("setState", ({ payload }) =>
        Effect.flatMap(member, ({ user, membership }) => configuration.setState(membership, user.id, payload)).pipe(
          Unexpected.orDie,
        ),
      )
      .handle("delete", ({ params }) =>
        Effect.flatMap(member, ({ user, membership }) =>
          configuration.removeRule(membership, user.id, params.ruleId),
        ).pipe(Unexpected.orDie),
      );
  }),
);

/** What Better Auth refused about a team, in the API's terms: 403 is forbidden, other 4xx are invalid requests. */
const fromAuthRefusal = {
  AuthForbidden: (error: Auth.AuthForbidden) => Effect.fail(new Session.Forbidden({ message: error.description })),
  AuthUnauthorized: (error: Auth.AuthUnauthorized) =>
    Effect.fail(new Session.InvalidRequest({ message: error.description })),
  AuthRejected: (error: Auth.AuthRejected) => Effect.fail(new Session.InvalidRequest({ message: error.description })),
};

const teams = HttpApiBuilder.group(HubApi.HubApi, "teams", (handlers) =>
  Effect.gen(function* () {
    const { member, manager } = yield* access;
    const auth = yield* Auth.Auth;
    const organizations = yield* Organizations.Organizations;
    const configuration = yield* Configuration.Configuration;
    const events = yield* EventBus.EventBus;
    const headers = Effect.map(HttpServerRequest.HttpServerRequest, (request) => request.headers);
    // Team rules reach members through their teams: a membership change changes their selections.
    const teamsChanged = (organizationId: Session.OrganizationId, userId: Session.UserId | null) =>
      events.publish(EventBus.Event.cases.SelectionChanged.make({ organizationId, userId }));

    const existing = Effect.fn("ConfigurationHandlers.existing")(function* (
      organizationId: Session.OrganizationId,
      teamId: Team.TeamId,
    ) {
      const found = yield* organizations.team(organizationId, teamId);
      if (Option.isNone(found)) {
        return yield* new Team.TeamNotFound({ teamId });
      }
      return found.value;
    });

    return handlers
      .handle("list", () =>
        Effect.flatMap(member, ({ membership }) => organizations.teams(membership.id)).pipe(Unexpected.orDie),
      )
      .handle("create", ({ payload }) =>
        Effect.gen(function* () {
          const { membership } = yield* manager;
          const teamId = yield* auth
            .createTeam(yield* headers, { organizationId: membership.id, name: payload.name })
            .pipe(Effect.catchTags(fromAuthRefusal));
          return yield* existing(membership.id, teamId).pipe(
            // Better Auth answered the ID of the team it just created.
            Effect.catchTag("TeamNotFound", () => Effect.die(`Better Auth created team ${teamId}, which is not there`)),
          );
        }).pipe(Unexpected.orDie),
      )
      .handle("update", ({ params, payload }) =>
        Effect.gen(function* () {
          const { membership } = yield* manager;
          yield* existing(membership.id, params.teamId);
          yield* auth
            .updateTeam(yield* headers, { organizationId: membership.id, teamId: params.teamId, name: payload.name })
            .pipe(Effect.catchTags(fromAuthRefusal));
          return yield* existing(membership.id, params.teamId);
        }).pipe(Unexpected.orDie),
      )
      .handle("delete", ({ params }) =>
        Effect.gen(function* () {
          const { membership } = yield* manager;
          yield* configuration.removeTeam(membership.id, params.teamId);
        }).pipe(Unexpected.orDie),
      )
      .handle("addMember", ({ params, payload }) =>
        Effect.gen(function* () {
          const { membership } = yield* manager;
          yield* existing(membership.id, params.teamId);
          yield* auth
            .addTeamMember(yield* headers, {
              organizationId: membership.id,
              teamId: params.teamId,
              userId: payload.userId,
            })
            .pipe(Effect.catchTags(fromAuthRefusal));
          yield* teamsChanged(membership.id, payload.userId);
          return yield* existing(membership.id, params.teamId);
        }).pipe(Unexpected.orDie),
      )
      .handle("removeMember", ({ params }) =>
        Effect.gen(function* () {
          const { membership } = yield* manager;
          yield* existing(membership.id, params.teamId);
          yield* auth
            .removeTeamMember(yield* headers, {
              organizationId: membership.id,
              teamId: params.teamId,
              userId: params.userId,
            })
            .pipe(Effect.catchTags(fromAuthRefusal));
          yield* teamsChanged(membership.id, params.userId);
          return yield* existing(membership.id, params.teamId);
        }).pipe(Unexpected.orDie),
      );
  }),
);

const selection = HttpApiBuilder.group(HubApi.HubApi, "selection", (handlers) =>
  Effect.gen(function* () {
    const { member } = yield* access;
    const configuration = yield* Configuration.Configuration;
    return handlers
      .handle("explain", ({ payload }) =>
        Effect.flatMap(member, ({ user, membership }) => configuration.explain(membership, user.id, payload)).pipe(
          Unexpected.orDie,
        ),
      )
      .handle("contextSignals", () =>
        Effect.flatMap(member, ({ user, membership }) => configuration.knownContextSignals(membership, user.id)).pipe(
          Unexpected.orDie,
        ),
      );
  }),
);

/** The organization's configuration: resources, bundles, named contexts, rules, teams, and selections. */
export const layer = Layer.mergeAll(resources, bundles, contexts, rules, teams, selection);
