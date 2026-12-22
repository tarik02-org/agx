import type * as Bundle from "@agx-hub/domain/Bundle";
import type * as Client from "@agx-hub/domain/Client";
import type * as ContextSignal from "@agx-hub/domain/ContextSignal";
import type * as NamedContext from "@agx-hub/domain/NamedContext";
import type * as Organization from "@agx-hub/domain/Organization";
import type * as Resource from "@agx-hub/domain/Resource";
import type * as Rule from "@agx-hub/domain/Rule";
import type * as Selection from "@agx-hub/domain/Selection";
import type * as Session from "@agx-hub/domain/Session";
import type * as Team from "@agx-hub/domain/Team";
import * as Context from "effect/Context";
import type * as Effect from "effect/Effect";
import type * as Clients from "./Clients.ts";
import type * as Database from "./Database.ts";
import type * as MemberAccess from "./MemberAccess.ts";
import type * as SelectionEngine from "./SelectionEngine.ts";

type Failure = Database.DatabaseError;

/** Why a rule may not be created as asked. */
export type RuleError =
  | Session.Forbidden
  | Session.InvalidRequest
  | Organization.MemberNotFound
  | Resource.ResourceNotFound
  | Bundle.BundleNotFound
  | NamedContext.NamedContextNotFound
  | Team.TeamNotFound;

/**
 * An organization's configuration: resources, bundles, named contexts and rules, and the selection they resolve to.
 */
export class Configuration extends Context.Service<
  Configuration,
  {
    readonly listResources: (
      organizationId: Session.OrganizationId,
    ) => Effect.Effect<ReadonlyArray<Resource.Resource>, Failure>;
    readonly visibleResources: (
      member: MemberAccess.Member,
    ) => Effect.Effect<ReadonlyArray<Resource.Resource>, Failure>;
    readonly visibleResource: (
      member: MemberAccess.Member,
      resourceId: Resource.ResourceId,
    ) => Effect.Effect<Resource.Resource, Resource.ResourceNotFound | Failure>;
    readonly changeableResource: (
      member: MemberAccess.Member,
      resourceId: Resource.ResourceId,
    ) => Effect.Effect<Resource.Resource, Resource.ResourceNotFound | Session.Forbidden | Failure>;
    readonly createResourceAs: (
      member: MemberAccess.Member,
      request: Resource.CreateResource,
    ) => Effect.Effect<
      Resource.Resource,
      Resource.ResourceIdTaken | Resource.MemoryResourceExists | Session.Forbidden | Failure
    >;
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
    readonly visibleBundles: (member: MemberAccess.Member) => Effect.Effect<ReadonlyArray<Bundle.Bundle>, Failure>;
    readonly createBundle: (
      member: MemberAccess.Member,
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
      member: MemberAccess.Member,
      bundleId: Bundle.BundleId,
      request: Bundle.UpdateBundle,
    ) => Effect.Effect<
      Bundle.Bundle,
      Bundle.BundleNotFound | Bundle.BundleCycle | Resource.ResourceNotFound | Session.Forbidden | Failure
    >;
    readonly removeBundle: (
      member: MemberAccess.Member,
      bundleId: Bundle.BundleId,
    ) => Effect.Effect<void, Bundle.BundleNotFound | Session.Forbidden | Failure>;

    readonly listContexts: (
      organizationId: Session.OrganizationId,
    ) => Effect.Effect<ReadonlyArray<NamedContext.NamedContext>, Failure>;
    readonly visibleContexts: (
      member: MemberAccess.Member,
    ) => Effect.Effect<ReadonlyArray<NamedContext.NamedContext>, Failure>;
    readonly createContext: (
      member: MemberAccess.Member,
      request: NamedContext.CreateNamedContext,
    ) => Effect.Effect<
      NamedContext.NamedContext,
      NamedContext.NamedContextIdTaken | Session.Forbidden | Session.InvalidRequest | Failure
    >;
    readonly updateContext: (
      member: MemberAccess.Member,
      contextId: NamedContext.ContextId,
      request: NamedContext.UpdateNamedContext,
    ) => Effect.Effect<
      NamedContext.NamedContext,
      NamedContext.NamedContextNotFound | Session.Forbidden | Session.InvalidRequest | Failure
    >;
    readonly removeContext: (
      member: MemberAccess.Member,
      contextId: NamedContext.ContextId,
    ) => Effect.Effect<
      void,
      NamedContext.NamedContextNotFound | NamedContext.NamedContextInUse | Session.Forbidden | Failure
    >;

    readonly listRules: (
      organizationId: Session.OrganizationId,
      userId: Session.UserId,
    ) => Effect.Effect<ReadonlyArray<SelectionEngine.StoredRule>, Failure>;
    readonly listPeopleRules: (
      membership: Session.Membership,
    ) => Effect.Effect<ReadonlyArray<SelectionEngine.StoredRule>, Session.Forbidden | Failure>;
    readonly createRule: (
      membership: Session.Membership,
      userId: Session.UserId,
      request: Rule.CreateRule,
    ) => Effect.Effect<Rule.Rule, RuleError | Failure>;
    readonly updateRule: (
      membership: Session.Membership,
      userId: Session.UserId,
      ruleId: Rule.RuleId,
      request: Rule.UpdateRule,
    ) => Effect.Effect<Rule.Rule, RuleError | Rule.RuleNotFound | Failure>;
    readonly editRule: (
      membership: Session.Membership,
      userId: Session.UserId,
      ruleId: Rule.RuleId,
      edit: Rule.EditRule,
    ) => Effect.Effect<Rule.EditedRule, RuleError | Rule.RuleNotFound | Failure>;
    readonly setState: (
      membership: Session.Membership,
      userId: Session.UserId,
      request: Selection.SetState,
    ) => Effect.Effect<Selection.StateSet, RuleError | Client.ClientNotFound | Failure>;
    readonly removeRule: (
      membership: Session.Membership,
      userId: Session.UserId,
      ruleId: Rule.RuleId,
    ) => Effect.Effect<void, Session.Forbidden | Rule.RuleNotFound | Failure>;
    readonly forgetMember: (
      organizationId: Session.OrganizationId,
      userId: Session.UserId,
    ) => Effect.Effect<void, Failure>;
    readonly removeTeam: (
      organizationId: Session.OrganizationId,
      teamId: Team.TeamId,
    ) => Effect.Effect<void, Team.TeamNotFound | Failure>;
    readonly checkActingFor: (
      membership: Session.Membership,
      callerId: Session.UserId,
      userId: Session.UserId,
    ) => Effect.Effect<void, Session.Forbidden | Organization.MemberNotFound | Failure>;

    readonly resolve: (
      organizationId: Session.OrganizationId,
      userId: Session.UserId,
      client: Clients.Settings | null,
      context: Selection.Context,
      signals: ReadonlyArray<ContextSignal.ContextSignal>,
      grants?: ReadonlyArray<SelectionEngine.Grant>,
    ) => Effect.Effect<Selection.Selection, Failure>;
    readonly knownContextSignals: (
      membership: Session.Membership,
      userId: Session.UserId,
    ) => Effect.Effect<ReadonlyArray<ContextSignal.KnownSignal>, Failure>;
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
