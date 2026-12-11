import * as Context from "effect/Context";
import * as Schema from "effect/Schema";
import * as HttpApiMiddleware from "effect/http-api/HttpApiMiddleware";

export const UserId = Schema.String.pipe(Schema.brand("UserId"));
export type UserId = typeof UserId.Type;

export const OrganizationId = Schema.String.pipe(Schema.brand("OrganizationId"));
export type OrganizationId = typeof OrganizationId.Type;

/** What a member may do in an organization: owners and admins manage members and invitations. */
export const Role = Schema.Literals(["owner", "admin", "member"]);
export type Role = typeof Role.Type;

export const User = Schema.Struct({
  id: UserId,
  name: Schema.String,
  email: Schema.String,
  image: Schema.NullOr(Schema.String),
});
export type User = typeof User.Type;

/** The organization a user belongs to, with their role in it and team-mode counts. */
export const Membership = Schema.Struct({
  id: OrganizationId,
  name: Schema.String,
  slug: Schema.String,
  role: Role,
  memberCount: Schema.optionalKey(Schema.Int),
  teamCount: Schema.optionalKey(Schema.Int),
  pendingInvitationCount: Schema.optionalKey(Schema.Int),
});
export type Membership = typeof Membership.Type;

/** The signed-in user; `organization` is `null` until they accept an invitation. */
export const Me = Schema.Struct({
  user: User,
  organization: Schema.NullOr(Membership),
});
export type Me = typeof Me.Type;

/** An external OpenID Connect provider users sign in with. */
const SignInProvider = Schema.Struct({
  id: Schema.String,
  name: Schema.String,
});

export const SignInOptions = Schema.Struct({
  providers: Schema.Array(SignInProvider),
  passkey: Schema.Boolean,
  /** Whether users sign in (and invitees sign up) with an email address and a password. */
  password: Schema.Boolean,
});
export type SignInOptions = typeof SignInOptions.Type;

export class Unauthorized extends Schema.TaggedError<Unauthorized>()(
  "Unauthorized",
  { message: Schema.String },
  { httpApiStatus: 401 },
) {}

export class Forbidden extends Schema.TaggedError<Forbidden>()(
  "Forbidden",
  { message: Schema.String },
  { httpApiStatus: 403 },
) {}

/** A request the server refused as invalid, with the reason for the user. */
export class InvalidRequest extends Schema.TaggedError<InvalidRequest>()(
  "InvalidRequest",
  { message: Schema.String },
  { httpApiStatus: 400 },
) {}

/** The browser session a request was authenticated by. */
export class CurrentSession extends Context.Service<
  CurrentSession,
  {
    readonly sessionId: string;
    readonly user: User;
  }
>()("@agx-hub/domain/Session/CurrentSession") {}

/** Requires a signed-in browser session (the Better Auth session cookie) and provides `CurrentSession`. */
export class Authentication extends HttpApiMiddleware.Service<Authentication, { provides: CurrentSession }>()(
  "@agx-hub/domain/Session/Authentication",
  { error: Unauthorized },
) {}

/** Passwords: at least 12 characters, as NIST SP 800-63B asks of single-factor passwords; at most 128. */
export const passwordLength = { min: 12, max: 128 } as const;
