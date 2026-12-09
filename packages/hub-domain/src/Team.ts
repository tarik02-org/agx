import * as Schema from "effect/Schema";
import * as Session from "./Session.ts";

export const TeamId = Schema.String.pipe(Schema.brand("TeamId"));
export type TeamId = typeof TeamId.Type;

/** A group of members in an organization; it assigns resources to them with cascade modes. */
export const Team = Schema.Struct({
  id: TeamId,
  name: Schema.String,
  members: Schema.Array(Session.User),
  createdAt: Schema.DateTimeUtcFromString,
});
export type Team = typeof Team.Type;

export const CreateTeam = Schema.Struct({
  name: Schema.Trimmed.check(Schema.isMinLength(1), Schema.isMaxLength(100)),
});
export type CreateTeam = typeof CreateTeam.Type;

export const AddTeamMember = Schema.Struct({ userId: Session.UserId });
export type AddTeamMember = typeof AddTeamMember.Type;

export class TeamNotFound extends Schema.TaggedError<TeamNotFound>()(
  "TeamNotFound",
  { teamId: Schema.String },
  { httpApiStatus: 404 },
) {}

/** A team's new name. */
export const UpdateTeam = CreateTeam;
export type UpdateTeam = typeof UpdateTeam.Type;
