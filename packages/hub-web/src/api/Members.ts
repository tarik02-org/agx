import type * as Organization from "@agx-hub/domain/Organization";
import type * as Session from "@agx-hub/domain/Session";
import * as Effect from "effect/Effect";
import { HubClient } from "./HubClient.ts";

export const changeRole = Effect.fn("Members.changeRole")(function* (
  memberId: Organization.MemberId,
  role: Session.Role,
) {
  const api = yield* HubClient;
  return yield* api.organization.updateMember({ params: { memberId }, payload: { role } });
});

export const remove = Effect.fn("Members.remove")(function* (memberId: Organization.MemberId) {
  const api = yield* HubClient;
  return yield* api.organization.removeMember({ params: { memberId } });
});

export const invite = Effect.fn("Members.invite")(function* (payload: Organization.CreateInvitation) {
  const api = yield* HubClient;
  return yield* api.invitations.create({ payload });
});

export const cancelInvitation = Effect.fn("Members.cancelInvitation")(function* (
  invitationId: Organization.InvitationId,
) {
  const api = yield* HubClient;
  return yield* api.invitations.cancel({ params: { invitationId } });
});

export const resendInvitation = Effect.fn("Members.resendInvitation")(function* (
  invitationId: Organization.InvitationId,
) {
  const api = yield* HubClient;
  return yield* api.invitations.resend({ params: { invitationId } });
});

export const acceptInvitation = Effect.fn("Members.acceptInvitation")(function* (
  invitationId: Organization.InvitationId,
) {
  const api = yield* HubClient;
  return yield* api.invitations.accept({ params: { invitationId } });
});
