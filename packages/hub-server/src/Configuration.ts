import type * as Bundle from "@agx-hub/domain/Bundle";
import type * as ContextTag from "@agx-hub/domain/ContextTag";
import type * as Organization from "@agx-hub/domain/Organization";
import type * as Resource from "@agx-hub/domain/Resource";
import type * as Rule from "@agx-hub/domain/Rule";
import type * as Session from "@agx-hub/domain/Session";
import type * as Team from "@agx-hub/domain/Team";
import type * as Client from "@agx-hub/domain/Client";
import type * as Selection from "@agx-hub/domain/Selection";
import * as Context from "effect/Context";
import type * as Effect from "effect/Effect";
import type * as Clients from "./Clients.ts";
import type * as SelectionEngine from "./SelectionEngine.ts";
import type * as Database from "./Database.ts";
import type * as MemberAccess from "./MemberAccess.ts";

type Failure = Database.DatabaseError;

/** Why a rule may not be created as asked. */
export type RuleError =
  | Session.Forbidden
  | Session.InvalidRequest
  | Organization.MemberNotFound
  | Resource.ResourceNotFound
  | Bundle.BundleNotFound
  | Team.TeamNotFound;

/**
 * An organization's configuration: resources, bundles and rules, and the selection they resolve to. Every
 * operation is scoped to the organization it is given; permissions on rules depend on their owner, so `createRule`
 * and `removeRule` check them here, while the handlers check them for resources and bundles.
 */
export class Configuration extends Context.Service<
  Configuration,
  {
    readonly listResources: (
      organizationId: Session.OrganizationId,
    ) => Effect.Effect<ReadonlyArray<Resource.Resource>, Failure>;
    /** The resources the member sees (`visibleTo`). */
    readonly visibleResources: (
      member: MemberAccess.Member,
    ) => Effect.Effect<ReadonlyArray<Resource.Resource>, Failure>;
    /** A resource the member sees; one they do not is not found. */
    readonly visibleResource: (
      member: MemberAccess.Member,
      resourceId: Resource.ResourceId,
    ) => Effect.Effect<Resource.Resource, Resource.ResourceNotFound | Failure>;
    /** A resource the member sees and may change (`mayChange`). */
    readonly changeableResource: (
      member: MemberAccess.Member,
      resourceId: Resource.ResourceId,
    ) => Effect.Effect<Resource.Resource, Resource.ResourceNotFound | Session.Forbidden | Failure>;
    /**
     * Creates a resource as the member: a personal one (`personal` or `draft`), or, for owners and admins, the
     * organization's.
     */
    readonly createResourceAs: (
      member: MemberAccess.Member,
      request: Resource.CreateResource,
    ) => Effect.Effect<Resource.Resource, Resource.ResourceIdTaken | Session.Forbidden | Failure>;
    readonly updateResourceAs: (
      member: MemberAccess.Member,
      resourceId: Resource.ResourceId,
      request: Resource.UpdateResource,
    ) => Effect.Effect<
      Resource.Resource,
      Resource.ResourceNotFound | Resource.ResourceKindChanged | Session.Forbidden | Failure
    >;
    readonly removeResourceAs: (
      member: MemberAccess.Member,
      resourceId: Resource.ResourceId,
    ) => Effect.Effect<void, Resource.ResourceNotFound | Session.Forbidden | Failure>;
    readonly instructionHistory: (
      member: MemberAccess.Member,
      resourceId: Resource.ResourceId,
    ) => Effect.Effect<Resource.InstructionHistory, Resource.ResourceNotFound | Session.InvalidRequest | Failure>;
    readonly rollbackInstruction: (
      member: MemberAccess.Member,
      resourceId: Resource.ResourceId,
      request: Resource.RollbackInstruction,
    ) => Effect.Effect<
      Resource.Resource,
      | Resource.ResourceNotFound
      | Resource.InstructionVersionNotFound
      | Session.Forbidden
      | Session.InvalidRequest
      | Failure
    >;
    readonly getResource: (
      organizationId: Session.OrganizationId,
      resourceId: Resource.ResourceId,
    ) => Effect.Effect<Resource.Resource, Resource.ResourceNotFound | Failure>;
    /**
     * Decides who gets a resource: its owner only (`Me`, which finishes a draft), or a team or everyone, which makes it
     * the organization's (owners and admins) and assigns it with the cascade mode.
     */
    readonly shareResource: (
      membership: Session.Membership,
      userId: Session.UserId,
      resourceId: Resource.ResourceId,
      share: Resource.ShareResource,
    ) => Effect.Effect<
      Resource.Resource,
      Resource.ResourceNotFound | Session.Forbidden | Session.InvalidRequest | Team.TeamNotFound | Failure
    >;

    readonly listBundles: (
      organizationId: Session.OrganizationId,
    ) => Effect.Effect<ReadonlyArray<Bundle.Bundle>, Failure>;
    readonly createBundle: (
      membership: Session.Membership,
      request: Bundle.CreateBundle,
    ) => Effect.Effect<
      Bundle.Bundle,
      | Bundle.BundleIdTaken
      | Bundle.BundleCycle
      | Bundle.BundleNotFound
      | Resource.ResourceNotFound
      | Session.Forbidden
      | Failure
    >;
    readonly updateBundle: (
      membership: Session.Membership,
      bundleId: Bundle.BundleId,
      request: Bundle.UpdateBundle,
    ) => Effect.Effect<
      Bundle.Bundle,
      Bundle.BundleNotFound | Bundle.BundleCycle | Resource.ResourceNotFound | Session.Forbidden | Failure
    >;
    /** Deletes the bundle; rules it leaves without targets go too. */
    readonly removeBundle: (
      membership: Session.Membership,
      bundleId: Bundle.BundleId,
    ) => Effect.Effect<void, Bundle.BundleNotFound | Session.Forbidden | Failure>;

    /** The organization's org and team rules and the user's own rules, in creation order. */
    readonly listRules: (
      organizationId: Session.OrganizationId,
      userId: Session.UserId,
    ) => Effect.Effect<ReadonlyArray<SelectionEngine.StoredRule>, Failure>;
    /** Every member's user-level rules, in creation order; for managers only. */
    readonly listPeopleRules: (
      membership: Session.Membership,
    ) => Effect.Effect<ReadonlyArray<SelectionEngine.StoredRule>, Session.Forbidden | Failure>;
    /**
     * Adds a rule in the member's organization; only managers add org and team rules, and user rules for another
     * member (`request.userId`). When the owner has a rule with the same conditions, action and mode, the targets
     * join that one instead, which is answered.
     */
    readonly createRule: (
      membership: Session.Membership,
      userId: Session.UserId,
      request: Rule.CreateRule,
    ) => Effect.Effect<Rule.Rule, RuleError | Failure>;
    /**
     * Replaces a rule's owner, conditions, action, targets and mode, keeping its ID and age; the user must be allowed
     * to delete the rule and to create the new one. Without `request.userId`, a user rule stays with the person it
     * belongs to.
     */
    readonly updateRule: (
      membership: Session.Membership,
      userId: Session.UserId,
      ruleId: Rule.RuleId,
      request: Rule.UpdateRule,
    ) => Effect.Effect<Rule.Rule, RuleError | Rule.RuleNotFound | Failure>;
    /**
     * Changes a rule's batch (`Rule.EditRule`), with the permissions of `updateRule`; a rule left without
     * targets is deleted, and `null` answered.
     */
    readonly editRule: (
      membership: Session.Membership,
      userId: Session.UserId,
      ruleId: Rule.RuleId,
      edit: Rule.EditRule,
    ) => Effect.Effect<Rule.EditedRule, RuleError | Rule.RuleNotFound | Failure>;
    /** Turns targets on, on request or off, in one transaction (`Selection.SetState`), with `createRule`'s checks. */
    readonly setState: (
      membership: Session.Membership,
      userId: Session.UserId,
      request: Selection.SetState,
    ) => Effect.Effect<Selection.StateSet, RuleError | Client.ClientNotFound | Failure>;
    /**
     * Deletes one of the user's own rules, or, for managers, an org or team rule or another member's rule. Another
     * member's rules are not found for anyone else.
     */
    readonly removeRule: (
      membership: Session.Membership,
      userId: Session.UserId,
      ruleId: Rule.RuleId,
    ) => Effect.Effect<void, Session.Forbidden | Rule.RuleNotFound | Failure>;
    /**
     * Forgets someone who left the organization: deletes their clients there with every credential bound to them,
     * their rules and their personal resources.
     */
    readonly forgetMember: (
      organizationId: Session.OrganizationId,
      userId: Session.UserId,
    ) => Effect.Effect<void, Failure>;
    /**
     * Deletes a team of the organization with its rules and shared credentials; an owner's or admin's to do, which the
     * caller checks. Its memberships go with it.
     */
    readonly removeTeam: (
      organizationId: Session.OrganizationId,
      teamId: Team.TeamId,
    ) => Effect.Effect<void, Team.TeamNotFound | Failure>;

    /**
     * Checks that `callerId` may act for `userId` in the organization: it is themselves, or they are an owner or admin
     * and `userId` is a member.
     */
    readonly checkActingFor: (
      membership: Session.Membership,
      callerId: Session.UserId,
      userId: Session.UserId,
    ) => Effect.Effect<void, Session.Forbidden | Organization.MemberNotFound | Failure>;

    /**
     * The selection of the user on the client in the context with its tags (all of them, see
     * `SelectionEngine.contextTags`), from the organization's configuration.
     */
    readonly resolve: (
      organizationId: Session.OrganizationId,
      userId: Session.UserId,
      client: Clients.Settings | null,
      context: Selection.Context,
      tags: ReadonlyArray<ContextTag.ContextTag>,
      /** The grants of the connection's session (`McpContexts.Grants`). */
      grants?: ReadonlyArray<SelectionEngine.Grant>,
    ) => Effect.Effect<Selection.Selection, Failure>;
    /** The context tags pickers suggest (`ContextTag.KnownTag`): the user's, and for managers every member's. */
    readonly knownContextTags: (
      membership: Session.Membership,
      userId: Session.UserId,
    ) => Effect.Effect<ReadonlyArray<ContextTag.KnownTag>, Failure>;
    /**
     * The selection as `callerId` asks to see it: their own, or for managers another member's (`request.userId`), on a
     * client of that person's.
     */
    readonly explain: (
      membership: Session.Membership,
      callerId: Session.UserId,
      request: Selection.ExplainRequest,
    ) => Effect.Effect<
      Selection.Selection,
      Session.Forbidden | Organization.MemberNotFound | Client.ClientNotFound | Failure
    >;
  }
>()("@agx-hub/server/Configuration") {}
