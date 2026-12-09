/**
 * Where something new is turned on for the person who adds it. A creation flow opened from My setup carries the place
 * selected there as the `setup` search parameter: its rule conditions, so what it adds joins the same rule the page's
 * switch would, and the page's own search, to go back to. Opened from anywhere else, what it adds is on everywhere.
 */
import * as Resource from "@agx-hub/domain/Resource";
import * as Rule from "@agx-hub/domain/Rule";
import * as Schema from "effect/Schema";
import { ContextSearch } from "#/components/context-picker.tsx";

export const FromSetup = Schema.Struct({
  /** The conditions a new resource is turned on under for its creator. */
  when: Rule.Conditions,
  /** My setup's search when the flow was opened: its context and where the switches apply. */
  page: Schema.Struct({ ...ContextSearch.fields, at: Schema.optional(Schema.String) }),
});
export type FromSetup = typeof FromSetup.Type;

export const TurnOnSearch = Schema.Struct({ setup: Schema.optional(FromSetup) });

/** Keeping a new personal resource for oneself, on under `when`. */
export const keepForMe = (when: Rule.Conditions | undefined): Resource.ShareResource =>
  Resource.ShareResource.cases.Me.make(when === undefined || Rule.conditionCount(when) === 0 ? {} : { when });
