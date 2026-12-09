/**
 * An organization's rules (`rules`) and their targets in order (`rule_targets`): org, team and user rules, one per
 * owner, conditions, action, mode and expiry (`rules_unique_scope`).
 */
import type * as Bundle from "@agx-hub/domain/Bundle";
import * as Rule from "@agx-hub/domain/Rule";
import type * as DateTime from "effect/DateTime";
import type * as Session from "@agx-hub/domain/Session";
import * as Context from "effect/Context";
import type * as Effect from "effect/Effect";
import type * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import type * as Database from "./Database.ts";
import type * as SelectionEngine from "./SelectionEngine.ts";

/** One rule of an organization. */
export interface RuleKey {
  readonly organizationId: Session.OrganizationId;
  readonly ruleId: Rule.RuleId;
}

/** What a rule is, besides its targets: its owner, conditions, action, mode, tightenings and expiry. */
export interface RuleColumns {
  readonly owner: Rule.Owner;
  /** The member a user rule is for; `null` for org and team rules. */
  readonly userId: Session.UserId | null;
  readonly conditions: Rule.Conditions;
  readonly action: Rule.Action;
  readonly mode: Rule.CascadeMode;
  readonly tighten: Rule.Tightenings;
  readonly expiresAt: DateTime.Utc | null;
}

/** Another rule already has the owner, conditions, action, mode and expiry a rule was changed to. */
export class RuleScopeTaken extends Schema.TaggedError<RuleScopeTaken>()("RuleScopeTaken", {
  ruleId: Rule.RuleId,
  /** The rule that has them, unless it is gone by the time it is looked up. */
  twinId: Schema.NullOr(Schema.String),
}) {}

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
    /**
     * Inserts a rule without targets, or, when one with its scope exists, adds the tightenings to that one; answers
     * the ID of the rule that holds them, locked until the surrounding transaction ends.
     */
    readonly upsert: (
      rule: RuleColumns & { readonly id: string; readonly organizationId: Session.OrganizationId },
    ) => Effect.Effect<Rule.RuleId, Failure>;
    /** Changes what a rule is, keeping its ID, age and targets. */
    readonly update: (rule: RuleKey & RuleColumns) => Effect.Effect<void, RuleScopeTaken | Failure>;
    /** Stores `targets` in place of the rule's targets, under its row lock, in the caller's transaction. */
    readonly replaceTargets: (
      rule: RuleKey & { readonly targets: ReadonlyArray<Bundle.Item> },
    ) => Effect.Effect<void, Failure>;
    readonly delete: (ruleId: Rule.RuleId) => Effect.Effect<void, Failure>;
    /** Deletes the organization's rules whose last target went with a resource or bundle. */
    readonly deleteEmptyIn: (organizationId: Session.OrganizationId) => Effect.Effect<void, Failure>;
    /** Deletes a member's user rules in the organization. */
    readonly deleteOwnedBy: (owner: {
      readonly organizationId: Session.OrganizationId;
      readonly userId: Session.UserId;
    }) => Effect.Effect<void, Failure>;
    /**
     * Takes a client's tag out of the user's rules' tags conditions, in the caller's transaction: a rule whose `client`
     * tags were only that one is deleted, since dropping it would widen the rule to every client; the others merge
     * into a rule that already has their new conditions.
     */
    readonly dropClientTag: (client: {
      readonly userId: Session.UserId;
      readonly tag: string;
    }) => Effect.Effect<void, Failure>;
    /** Deletes the rules expired at `now`; answers how many. */
    readonly deleteExpired: (now: Date) => Effect.Effect<number, Failure>;
    /** Deletes the user rules of people no longer members of the organization; answers how many. */
    readonly deleteDeparted: Effect.Effect<number, Failure>;
    /** Deletes every organization's rules left without targets; answers how many. */
    readonly deleteEmpty: Effect.Effect<number, Failure>;
  }
>()("@agx-hub/server/RuleStore") {}
