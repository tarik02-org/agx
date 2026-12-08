import * as Schema from "effect/Schema";
import * as Session from "./Session.ts";

export const MemberId = Schema.String.pipe(Schema.brand("MemberId"));
export type MemberId = typeof MemberId.Type;

export const InvitationId = Schema.String.pipe(Schema.brand("InvitationId"));
export type InvitationId = typeof InvitationId.Type;

export const Member = Schema.Struct({
  id: MemberId,
  role: Session.Role,
  user: Session.User,
  createdAt: Schema.DateTimeUtcFromString,
});
export interface Member extends Schema.Schema.Type<typeof Member> {}

export const InvitationStatus = Schema.Literals(["pending", "accepted", "rejected", "canceled"]);
export type InvitationStatus = typeof InvitationStatus.Type;

export const Invitation = Schema.Struct({
  id: InvitationId,
  email: Schema.String,
  role: Session.Role,
  status: InvitationStatus,
  expiresAt: Schema.DateTimeUtcFromString,
});
export interface Invitation extends Schema.Schema.Type<typeof Invitation> {}

/** What the invitation page shows before the invitee signs in. */
export const InvitationDetails = Schema.Struct({
  id: InvitationId,
  email: Schema.String,
  role: Session.Role,
  status: InvitationStatus,
  organizationName: Schema.String,
  inviterName: Schema.String,
  expiresAt: Schema.DateTimeUtcFromString,
});
export interface InvitationDetails extends Schema.Schema.Type<typeof InvitationDetails> {}

export const CreateInvitation = Schema.Struct({
  email: Schema.Trimmed.check(Schema.isPattern(/^[^\s@]+@[^\s@]+$/)),
  role: Session.Role,
});
export interface CreateInvitation extends Schema.Schema.Type<typeof CreateInvitation> {}

/** A member's new role. Better Auth decides who may set which: only owners make or unmake owners. */
export const UpdateMember = Schema.Struct({ role: Session.Role });
export interface UpdateMember extends Schema.Schema.Type<typeof UpdateMember> {}

export class MemberNotFound extends Schema.TaggedError<MemberNotFound>()(
  "MemberNotFound",
  { memberId: Schema.String },
  { httpApiStatus: 404 },
) {}

export class InvitationNotFound extends Schema.TaggedError<InvitationNotFound>()(
  "InvitationNotFound",
  { invitationId: Schema.String },
  { httpApiStatus: 404 },
) {}

/** The signed-in user belongs to no organization yet. */
export class NoOrganization extends Schema.TaggedError<NoOrganization>()(
  "NoOrganization",
  { message: Schema.String },
  { httpApiStatus: 403 },
) {}

export const OrganizationName = Schema.Trimmed.check(Schema.isMinLength(1), Schema.isMaxLength(100));

/** A new name for the organization; its slug stays. */
export const UpdateOrganization = Schema.Struct({ name: OrganizationName });
export interface UpdateOrganization extends Schema.Schema.Type<typeof UpdateOrganization> {}

/** What the Settings page shows: the organization, and how the deployment it runs on is set up. */
export const Settings = Schema.Struct({
  id: Session.OrganizationId,
  name: Schema.String,
  slug: Schema.String,
  /** The address agx hub is served at (`AGX_HUB_PUBLIC_URL`). */
  publicUrl: Schema.String,
  signIn: Session.SignInOptions,
  /** How long the audit log keeps a tool call (`AGX_HUB_AUDIT_RETENTION`), in days. */
  auditRetentionDays: Schema.Finite,
});
export interface Settings extends Schema.Schema.Type<typeof Settings> {}
