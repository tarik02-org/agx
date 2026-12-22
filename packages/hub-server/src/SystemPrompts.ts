/**
 * Captured default system prompts (ADR 0018): agx launchers push the default prompt of a harness version and model
 * through `hub_put_system_prompt`; members read them to preview `SystemPrompt` resources against, owners and admins
 * delete them.
 */
import type * as Client from "@agx-hub/domain/Client";
import type * as Session from "@agx-hub/domain/Session";
import type * as SystemPrompt from "@agx-hub/domain/SystemPrompt";
import * as Context from "effect/Context";
import type * as Effect from "effect/Effect";
import type * as Database from "./Database.ts";
import type * as MemberAccess from "./MemberAccess.ts";

/** Who pushed a captured prompt: the organization it is kept for and the client it came through. */
export interface Capturer {
  readonly organizationId: Session.OrganizationId;
  readonly clientId: Client.ClientId;
}

export class SystemPrompts extends Context.Service<
  SystemPrompts,
  {
    /** Keeps a pushed prompt, replacing the one of the same harness, version and model. */
    readonly capture: (
      by: Capturer,
      input: SystemPrompt.CapturedInput,
    ) => Effect.Effect<SystemPrompt.CapturedSummary, Database.DatabaseError>;
    /** The member's organization's captured prompts, without their text. */
    readonly list: (
      member: MemberAccess.Member,
    ) => Effect.Effect<ReadonlyArray<SystemPrompt.CapturedSummary>, Database.DatabaseError>;
    readonly get: (
      member: MemberAccess.Member,
      id: SystemPrompt.CapturedId,
    ) => Effect.Effect<SystemPrompt.Captured, SystemPrompt.CapturedNotFound | Database.DatabaseError>;
    /** Owners and admins only. */
    readonly remove: (
      member: MemberAccess.Member,
      id: SystemPrompt.CapturedId,
    ) => Effect.Effect<void, Session.Forbidden | SystemPrompt.CapturedNotFound | Database.DatabaseError>;
  }
>()("@agx-hub/server/SystemPrompts") {}
