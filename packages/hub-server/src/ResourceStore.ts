/**
 * An organization's resources (`resources`) and the saved versions of its instructions (`instruction_versions`). What
 * hangs off a resource goes with it by cascade: its connections, server secrets, approvals, instruction versions, and
 * the bundle items and rule targets naming it. The rules it leaves without targets are the caller's to drop
 * (`RuleStore.deleteEmptyIn`).
 */
import type * as Resource from "@agx-hub/domain/Resource";
import type * as Session from "@agx-hub/domain/Session";
import type * as Skill from "@agx-hub/domain/Skill";
import * as Context from "effect/Context";
import type * as Effect from "effect/Effect";
import type * as Option from "effect/Option";
import type * as Database from "./Database.ts";

/** One resource of an organization. */
export interface ResourceKey {
  readonly organizationId: Session.OrganizationId;
  readonly resourceId: Resource.ResourceId;
}

/** A resource to insert. */
export interface NewResource {
  readonly organizationId: Session.OrganizationId;
  readonly id: Resource.ResourceId;
  readonly name: string;
  readonly description: string;
  readonly spec: Resource.ResourceSpec;
  /** Whose personal resource it is; `null` for the organization's. */
  readonly ownerId: Session.UserId | null;
  readonly draft: boolean;
  readonly labels: ReadonlyArray<Resource.Label>;
}

/** What an update writes; without `labels`, the stored ones stay. */
export interface ResourceChange extends ResourceKey {
  readonly name: string;
  readonly description: string;
  readonly spec: Resource.ResourceSpec;
  readonly labels?: ReadonlyArray<Resource.Label> | undefined;
}

/** What an instructions resource serves, as one of its versions saves it. */
export interface InstructionSnapshot {
  readonly name: string;
  readonly description: string;
  readonly content: string;
  readonly order: number;
}

/** A version to save: the next number after the resource's newest. */
export interface NewInstructionVersion extends ResourceKey {
  readonly snapshot: InstructionSnapshot;
  readonly author: Resource.InstructionAuthor | null;
  readonly message: string | null;
}

type Failure = Database.DatabaseError;

export class ResourceStore extends Context.Service<
  ResourceStore,
  {
    /** The organization's resources, by ID. */
    readonly list: (organizationId: Session.OrganizationId) => Effect.Effect<ReadonlyArray<Resource.Resource>, Failure>;
    readonly find: (key: ResourceKey) => Effect.Effect<Option.Option<Resource.Resource>, Failure>;
    /** The IDs of every resource of the organization. */
    readonly ids: (organizationId: Session.OrganizationId) => Effect.Effect<ReadonlyArray<string>, Failure>;
    /** The IDs of the organization's own resources, which no member owns. */
    readonly sharedIds: (organizationId: Session.OrganizationId) => Effect.Effect<ReadonlyArray<string>, Failure>;
    /** The skill resources serving a source's skills, by ID. */
    readonly usingSource: (source: {
      readonly organizationId: Session.OrganizationId;
      readonly sourceId: Skill.SkillSourceId;
    }) => Effect.Effect<ReadonlyArray<string>, Failure>;
    /** Inserts the resource; `false` when its ID is taken. */
    readonly insert: (resource: NewResource) => Effect.Effect<boolean, Failure>;
    /** `false` when there is no such resource. */
    readonly update: (change: ResourceChange) => Effect.Effect<boolean, Failure>;
    /** Locks the resource's row until the surrounding transaction ends; `false` when there is no such resource. */
    readonly lock: (key: ResourceKey) => Effect.Effect<boolean, Failure>;
    /** Finishes a draft, leaving it its owner's. */
    readonly finishDraft: (key: ResourceKey) => Effect.Effect<void, Failure>;
    /** Makes the resource the organization's, finishing it if it was a draft. */
    readonly share: (key: ResourceKey) => Effect.Effect<void, Failure>;
    /** `false` when there was no such resource. */
    readonly delete: (key: ResourceKey) => Effect.Effect<boolean, Failure>;
    /** Deletes a member's personal resources in the organization. */
    readonly deleteOwnedBy: (owner: {
      readonly organizationId: Session.OrganizationId;
      readonly userId: Session.UserId;
    }) => Effect.Effect<number, Failure>;
    /** Deletes the personal resources of people no longer members of the organization; answers how many. */
    readonly deleteDeparted: Effect.Effect<number, Failure>;
    readonly recordInstructionVersion: (version: NewInstructionVersion) => Effect.Effect<void, Failure>;
    /** The resource's saved instruction versions, newest (the one served) first. */
    readonly instructionVersions: (
      key: ResourceKey,
    ) => Effect.Effect<ReadonlyArray<Resource.InstructionVersion>, Failure>;
    readonly findInstructionVersion: (
      version: ResourceKey & { readonly version: number },
    ) => Effect.Effect<Option.Option<InstructionSnapshot>, Failure>;
  }
>()("@agx-hub/server/ResourceStore") {}
