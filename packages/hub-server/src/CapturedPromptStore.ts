/**
 * The default system prompts agx launchers captured (`captured_system_prompts`): one per harness, version and model in
 * an organization, the latest push replacing the one before.
 */
import type * as Client from "@agx-hub/domain/Client";
import type * as Harness from "@agx-hub/domain/Harness";
import type * as Session from "@agx-hub/domain/Session";
import type * as SystemPrompt from "@agx-hub/domain/SystemPrompt";
import * as Context from "effect/Context";
import type * as Effect from "effect/Effect";
import type * as Option from "effect/Option";
import type * as Database from "./Database.ts";

export interface CapturedKey {
  readonly organizationId: Session.OrganizationId;
  readonly id: SystemPrompt.CapturedId;
}

/** A captured prompt to keep; `id` names it only when its harness, version and model have none yet. */
export interface NewCaptured extends CapturedKey {
  readonly harness: Harness.HarnessName;
  readonly version: string;
  readonly model: string;
  readonly text: string;
  /** SHA-256 of `text`, lowercase hex. */
  readonly digest: string;
  /** The client that pushed it. */
  readonly clientId: Client.ClientId | null;
}

type Failure = Database.DatabaseError;

export class CapturedPromptStore extends Context.Service<
  CapturedPromptStore,
  {
    /** The organization's captured prompts, without their text, by harness, version and model. */
    readonly list: (
      organizationId: Session.OrganizationId,
    ) => Effect.Effect<ReadonlyArray<SystemPrompt.CapturedSummary>, Failure>;
    readonly find: (key: CapturedKey) => Effect.Effect<Option.Option<SystemPrompt.Captured>, Failure>;
    /**
     * Keeps a captured prompt, replacing the text, digest, client and time of the one with its harness, version and
     * model, which keeps its ID; then deletes the organization's oldest (by capture time) beyond `keep`, never this
     * one. Answers what is kept.
     */
    readonly upsert: (captured: NewCaptured, keep: number) => Effect.Effect<SystemPrompt.CapturedSummary, Failure>;
    /** `false` when there was no such prompt. */
    readonly delete: (key: CapturedKey) => Effect.Effect<boolean, Failure>;
  }
>()("@agx-hub/server/CapturedPromptStore") {}
