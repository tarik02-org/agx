import * as Schema from "effect/Schema";
import * as Resource from "./Resource.ts";
import * as Session from "./Session.ts";

export const MachineId = Schema.String.pipe(Schema.brand("MachineId"));
export type MachineId = typeof MachineId.Type;

/** A machine name as typed: trimmed, 1 to 100 characters. */
export const MachineName = Schema.Trimmed.check(Schema.isMinLength(1), Schema.isMaxLength(100));

/**
 * A named host the user runs harnesses on. Every harness credential is bound to one. It gives a connection's context the tags
 * `machine:<name>` and its own tags (`work`, `server`), which rules' tag conditions match.
 */
export const Machine = Schema.Struct({
  id: MachineId,
  name: Schema.String,
  tags: Schema.Array(Resource.Tag),
  createdAt: Schema.DateTimeUtcFromString,
});
export interface Machine extends Schema.Schema.Type<typeof Machine> {}

/** Which machine a new credential is bound to: one the user has, or a new one by name. */
export const MachineChoice = Schema.TaggedUnion({
  Existing: { machineId: MachineId },
  New: { name: MachineName },
});
export type MachineChoice = typeof MachineChoice.Type;

/** Whose machines to list: the signed-in user's, or for owners and admins another member's. */
export const MachinesQuery = Schema.Struct({ userId: Schema.optional(Session.UserId) });
export interface MachinesQuery extends Schema.Schema.Type<typeof MachinesQuery> {}

export const CreateMachine = Schema.Struct({ name: MachineName });
export interface CreateMachine extends Schema.Schema.Type<typeof CreateMachine> {}

/** A machine as changed: what is given is replaced. */
export const UpdateMachine = Schema.Struct({
  name: Schema.optionalKey(MachineName),
  tags: Schema.optionalKey(Resource.Tags),
});
export interface UpdateMachine extends Schema.Schema.Type<typeof UpdateMachine> {}

export class MachineNotFound extends Schema.TaggedError<MachineNotFound>()(
  "MachineNotFound",
  { machineId: Schema.String },
  { httpApiStatus: 404 },
) {}

export class MachineNameTaken extends Schema.TaggedError<MachineNameTaken>()(
  "MachineNameTaken",
  { machineName: Schema.String },
  { httpApiStatus: 409 },
) {}
