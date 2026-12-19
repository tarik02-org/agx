import * as HubApi from "@agx-hub/domain/HubApi";
import * as Effect from "effect/Effect";
import * as HttpApiBuilder from "effect/http-api/HttpApiBuilder";
import * as ConfigurationHandlers from "./ConfigurationHandlers.ts";
import type * as MemberAccess from "./MemberAccess.ts";
import * as SystemPrompts from "./SystemPrompts.ts";
import * as Unexpected from "./Unexpected.ts";

/** The default system prompts agx launchers captured: members list and read them, owners and admins delete them. */
export const layer = HttpApiBuilder.group(HubApi.HubApi, "systemPrompts", (handlers) =>
  Effect.gen(function* () {
    const { member } = yield* ConfigurationHandlers.access;
    const systemPrompts = yield* SystemPrompts.SystemPrompts;
    const asMember = Effect.map(member, ({ user, membership }): MemberAccess.Member => ({
      userId: user.id,
      membership,
    }));
    return handlers
      .handle("captured", () => Effect.flatMap(asMember, systemPrompts.list).pipe(Unexpected.orDie))
      .handle("capturedText", ({ params }) =>
        Effect.flatMap(asMember, (found) => systemPrompts.get(found, params.capturedId)).pipe(Unexpected.orDie),
      )
      .handle("deleteCaptured", ({ params }) =>
        Effect.flatMap(asMember, (found) => systemPrompts.remove(found, params.capturedId)).pipe(Unexpected.orDie),
      );
  }),
);
