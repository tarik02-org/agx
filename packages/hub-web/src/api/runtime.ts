import * as Layer from "effect/Layer";
import * as ManagedRuntime from "effect/ManagedRuntime";
import { AuthClientLive } from "./AuthClientLive.ts";
import { HubClientLive } from "./HubClientLive.ts";
import { SkillDraftsLive } from "./SkillDraftsLive.ts";

/** The app's one runtime: built on first use and kept for the page's lifetime. */
export const runtime = ManagedRuntime.make(Layer.mergeAll(HubClientLive, AuthClientLive));

/** The skill editor's drafts on a runtime of their own: storage that cannot open must not take the API client down. */
export const draftsRuntime = ManagedRuntime.make(SkillDraftsLive);
