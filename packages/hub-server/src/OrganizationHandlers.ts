import { HubApi, Organization, Session } from "@agx-hub/domain";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpApiBuilder from "effect/http-api/HttpApiBuilder";
import * as Auth from "./Auth.ts";
import * as AuthConfig from "./AuthConfig.ts";
import * as Cleanup from "./Cleanup.ts";
import * as Configuration from "./Configuration.ts";
import * as Organizations from "./Organizations.ts";
import * as Database from "./Database.ts";
import * as ToolCalls from "./ToolCalls.ts";

/** What Better Auth refused, in the API's terms: 401 and 403 are forbidden, other 4xx are invalid requests. */
const fromAuthError = (error: Auth.AuthError): Effect.Effect<never, Session.Forbidden | Session.InvalidRequest> =>
  error.status === 403 || error.status === 401
    ? Effect.fail(new Session.Forbidden({ message: error.description }))
    : error.status !== undefined && error.status >= 400 && error.status < 500
      ? Effect.fail(new Session.InvalidRequest({ message: error.description }))
      : Effect.die(error);

const requestHeaders = Effect.map(HttpServerRequest.HttpServerRequest, (request) => request.headers);

const organization = HttpApiBuilder.group(HubApi.HubApi, "organization", (handlers) =>
  Effect.gen(function* () {
    const auth = yield* Auth.Auth;
    const organizations = yield* Organizations.Organizations;
    const configuration = yield* Configuration.Configuration;
    const authConfig = yield* AuthConfig.AuthConfig;
    const toolCalls = yield* ToolCalls.ToolCalls;

    const membership = Effect.gen(function* () {
      const { user } = yield* Session.CurrentSession;
      const found = yield* organizations.membership(user.id);
      if (Option.isNone(found)) {
        return yield* new Organization.NoOrganization({ message: "You belong to no organization yet" });
      }
      return found.value;
    });

    const manager = Effect.gen(function* () {
      const found = yield* membership;
      if (found.role === "member") {
        return yield* new Session.Forbidden({
          message: "Only owners and admins manage members and invitations, and rename the organization",
        });
      }
      return found;
    });

    const existingMember = Effect.fn("OrganizationHandlers.existingMember")(function* (
      organizationId: Session.OrganizationId,
      memberId: Organization.MemberId,
    ) {
      const found = yield* organizations.memberById(organizationId, memberId);
      if (Option.isNone(found)) {
        return yield* new Organization.MemberNotFound({ memberId });
      }
      return found.value;
    });

    const settingsOf = Effect.fn("OrganizationHandlers.settingsOf")(function* (found: Session.Membership) {
      const retention = yield* Cleanup.auditRetention.pipe(Effect.orDie);
      const settings: Organization.Settings = {
        id: found.id,
        name: found.name,
        slug: found.slug,
        publicUrl: authConfig.publicUrl.origin,
        signIn: auth.signInOptions,
        auditRetentionDays: Duration.toDays(retention),
      };
      return settings;
    });

    return handlers
      .handle("settings", () => Effect.flatMap(membership, settingsOf).pipe(Database.orDie))
      .handle("update", ({ payload }) =>
        Effect.gen(function* () {
          const { user } = yield* Session.CurrentSession;
          const found = yield* manager;
          yield* auth
            .updateOrganization(yield* requestHeaders, { organizationId: found.id, name: payload.name })
            .pipe(Effect.catchTag("AuthError", fromAuthError));
          // The audit log is of tool calls; a rename is rare enough to show there too, as agx hub's own.
          yield* toolCalls.record(
            {
              organizationId: found.id,
              userId: user.id,
              machineId: null,
              resourceId: null,
              tool: "rename_organization",
            },
            "ok",
            0,
          );
          return yield* settingsOf({ id: found.id, name: payload.name, slug: found.slug, role: found.role });
        }).pipe(Database.orDie),
      )
      .handle("members", () =>
        Effect.flatMap(membership, (found) => organizations.members(found.id)).pipe(Database.orDie),
      )
      .handle("updateMember", ({ params, payload }) =>
        Effect.gen(function* () {
          const found = yield* manager;
          yield* existingMember(found.id, params.memberId);
          yield* auth
            .updateMemberRole(yield* requestHeaders, {
              organizationId: found.id,
              memberId: params.memberId,
              role: payload.role,
            })
            .pipe(Effect.catchTag("AuthError", fromAuthError));
          return yield* existingMember(found.id, params.memberId).pipe(Effect.orDie);
        }).pipe(Database.orDie),
      )
      .handle("removeMember", ({ params }) =>
        Effect.gen(function* () {
          const found = yield* manager;
          const removed = yield* existingMember(found.id, params.memberId);
          // Better Auth also takes them off the organization's teams.
          yield* auth
            .removeMember(yield* requestHeaders, { organizationId: found.id, memberId: params.memberId })
            .pipe(Effect.catchTag("AuthError", fromAuthError));
          yield* configuration.forgetMember(found.id, removed.user.id);
        }).pipe(Database.orDie),
      )
      .handle("resendInvitation", ({ params }) =>
        Effect.gen(function* () {
          const found = yield* manager;
          const pending = (yield* organizations.invitations(found.id)).find(
            (invitation) => invitation.id === params.invitationId,
          );
          if (pending === undefined) {
            return yield* new Organization.InvitationNotFound({ invitationId: params.invitationId });
          }
          const headers = yield* requestHeaders;
          const invitationId = yield* auth
            .resendInvitation(headers, { organizationId: found.id, email: pending.email, role: pending.role })
            .pipe(Effect.catchTag("AuthError", fromAuthError));
          // An expired invitation is not renewed: Better Auth made a new one, which replaces it.
          if (invitationId !== pending.id) {
            yield* auth.cancelInvitation(headers, pending.id).pipe(Effect.catchTag("AuthError", fromAuthError));
          }
          const renewed = (yield* organizations.invitations(found.id)).find(
            (invitation) => invitation.id === invitationId,
          );
          if (renewed === undefined) {
            return yield* Effect.die(`Better Auth renewed invitation ${invitationId}, which is not pending`);
          }
          return renewed;
        }).pipe(Database.orDie),
      )
      .handle("invitations", () =>
        Effect.flatMap(manager, (found) => organizations.invitations(found.id)).pipe(Database.orDie),
      )
      .handle("invite", ({ payload }) =>
        Effect.gen(function* () {
          const found = yield* manager;
          const headers = yield* requestHeaders;
          const invitationId = yield* auth
            .invite(headers, { organizationId: found.id, email: payload.email, role: payload.role })
            .pipe(Effect.catchTag("AuthError", fromAuthError));
          const invitations = yield* organizations.invitations(found.id);
          const created = invitations.find((invitation) => invitation.id === invitationId);
          if (created === undefined) {
            return yield* Effect.die(`Better Auth created invitation ${invitationId}, which is not pending`);
          }
          return created;
        }).pipe(Database.orDie),
      )
      .handle("cancelInvitation", ({ params }) =>
        Effect.gen(function* () {
          const headers = yield* requestHeaders;
          yield* auth
            .cancelInvitation(headers, params.invitationId)
            .pipe(
              Effect.catchTag(
                "AuthError",
                (error): Effect.Effect<never, Organization.InvitationNotFound | Session.Forbidden> =>
                  error.status === 400 || error.status === 404
                    ? Effect.fail(new Organization.InvitationNotFound({ invitationId: params.invitationId }))
                    : error.status === 403
                      ? Effect.fail(new Session.Forbidden({ message: error.description }))
                      : Effect.die(error),
              ),
            );
        }),
      )
      .handle("acceptInvitation", ({ params }) =>
        Effect.gen(function* () {
          const headers = yield* requestHeaders;
          yield* auth
            .acceptInvitation(headers, params.invitationId)
            .pipe(
              Effect.catchTag(
                "AuthError",
                (error): Effect.Effect<never, Organization.InvitationNotFound | Session.InvalidRequest> =>
                  error.status === 404
                    ? Effect.fail(new Organization.InvitationNotFound({ invitationId: params.invitationId }))
                    : error.status !== undefined && error.status >= 400 && error.status < 500
                      ? Effect.fail(new Session.InvalidRequest({ message: error.description }))
                      : Effect.die(error),
              ),
            );
        }),
      );
  }),
);

const invitations = HttpApiBuilder.group(HubApi.HubApi, "invitations", (handlers) =>
  Effect.gen(function* () {
    const organizations = yield* Organizations.Organizations;
    return handlers.handle("get", ({ params }) =>
      Effect.gen(function* () {
        const found = yield* organizations.invitation(params.invitationId);
        if (Option.isNone(found)) {
          return yield* new Organization.InvitationNotFound({ invitationId: params.invitationId });
        }
        return found.value;
      }).pipe(Database.orDie),
    );
  }),
);

export const layer = Layer.mergeAll(organization, invitations);
