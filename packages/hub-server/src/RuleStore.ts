/**
 * An organization's named rules (`rules`) and their targets in order (`rule_targets`): org, team and user rules.
 */
import type * as NamedContext from "@agx-hub/domain/NamedContext";
import type * as Rule from "@agx-hub/domain/Rule";
import type * as Session from "@agx-hub/domain/Session";
import * as Context from "effect/Context";
import type * as DateTime from "effect/DateTime";
import type * as Effect from "effect/Effect";
import type * as Option from "effect/Option";
import type * as Database from "./Database.ts";
import type * as SelectionEngine from "./SelectionEngine.ts";

/** One rule of an organization. */
export interface RuleKey {
  readonly organizationId: Session.OrganizationId;
  readonly ruleId: Rule.RuleId;
}

/** A rule's own columns, besides its targets. */
export interface RuleColumns {
  readonly name: string;
  readonly description: string;
  readonly enabled: boolean;
  readonly priority: Rule.Priority;
  readonly kind: Rule.RuleKind;
  readonly owner: Rule.Owner;
  /** The member a user rule is for; `null` for org and team rules. */
  readonly userId: Session.UserId | null;
  readonly contextId: NamedContext.ContextId | null;
  readonly conditions: Rule.Conditions;
  readonly mode: Rule.CascadeMode;
  readonly tighten: Rule.Tightenings;
  readonly expiresAt: DateTime.Utc | null;
}

type Failure = Database.DatabaseError;

export class RuleStore extends Context.Service<
  RuleStore,
  {
    /** The organization's org and team rules and the user's own rules, expired ones too, in creation order. */
    readonly list: (rules: {
      readonly organizationId: Session.OrganizationId;
      readonly userId: Session.UserId;
    }) => Effect.Effect<ReadonlyArray<SelectionEngine.StoredRule>, Failure>;
    /** The user rules of the organization's members, expired ones too, in creation order. */
    readonly listPeople: (
      organizationId: Session.OrganizationId,
    ) => Effect.Effect<ReadonlyArray<SelectionEngine.StoredRule>, Failure>;
    readonly find: (key: RuleKey) => Effect.Effect<Option.Option<SelectionEngine.StoredRule>, Failure>;
    /** Locks the rule's row until the surrounding transaction ends. */
    readonly lock: (key: RuleKey) => Effect.Effect<void, Failure>;
    /** Inserts a new rule without targets; answers its ID. */
    readonly insert: (
      rule: RuleColumns & { readonly id: string; readonly organizationId: Session.OrganizationId },
    ) => Effect.Effect<Rule.RuleId, Failure>;
    /** Changes a rule's columns, keeping its ID, age and targets. */
    readonly update: (rule: RuleKey & RuleColumns) => Effect.Effect<void, Failure>;
    /** Stores `targets` in place of the rule's lists of targets, under its row lock, in the caller's transaction. */
    readonly replaceTargets: (rule: RuleKey & { readonly targets: Rule.TargetLists }) => Effect.Effect<void, Failure>;
    readonly delete: (ruleId: Rule.RuleId) => Effect.Effect<void, Failure>;
    /** Deletes the organization's rules left with neither targets nor tightenings. */
    readonly deleteEmptyIn: (organizationId: Session.OrganizationId) => Effect.Effect<void, Failure>;
    /** Deletes a member's user rules in the organization. */
    readonly deleteOwnedBy: (owner: {
      readonly organizationId: Session.OrganizationId;
      readonly userId: Session.UserId;
    }) => Effect.Effect<void, Failure>;
    /**
     * Takes a client's signal (`client:<slug>`) out of the user's rules' inline signals: a rule whose `client` signals
     * were only that one (and has no named context) is deleted so dropping it does not widen the rule to every client.
     */
    readonly dropClientSignal: (client: {
      readonly userId: Session.UserId;
      readonly signal: string;
    }) => Effect.Effect<void, Failure>;
    /** Deletes the rules expired at `now`; answers how many. */
    readonly deleteExpired: (now: Date) => Effect.Effect<number, Failure>;
    /** Deletes the user rules of people no longer members of the organization; answers how many. */
    readonly deleteDeparted: Effect.Effect<number, Failure>;
    /** Deletes every organization's rules left with neither targets nor tightenings; answers how many. */
    readonly deleteEmpty: Effect.Effect<number, Failure>;
  }
>()("@agx-hub/server/RuleStore") {}
