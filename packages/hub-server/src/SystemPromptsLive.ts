import * as SystemPrompt from "@agx-hub/domain/SystemPrompt";
import * as Digest from "effect/crypto/Digest";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import { CapturedPromptStore } from "./CapturedPromptStore.ts";
import * as MemberAccess from "./MemberAccess.ts";
import * as RandomId from "./RandomId.ts";
import { SystemPrompts } from "./SystemPrompts.ts";
import type { Capturer } from "./SystemPrompts.ts";

/**
 * How many captured prompts an organization keeps; a push beyond it deletes the oldest. Any client of the organization
 * may push, so pushes are capped rather than trusted: each harness version and model needs one, and a few hundred
 * cover every combination an organization runs.
 */
export const perOrganization = 200;

export const makeSystemPrompts = Effect.fn("makeSystemPrompts")(function* () {
  const store = yield* CapturedPromptStore;
  const digest = yield* Digest.Digest;
  const random = yield* SecureRandom.SecureRandom;

  const capture = Effect.fn("SystemPrompts.capture")(function* (by: Capturer, input: SystemPrompt.CapturedInput) {
    const hex = yield* digest.digestHex(Digest.sha256, new TextEncoder().encode(input.text));
    const id = SystemPrompt.CapturedId.make(
      yield* RandomId.make("spc_").pipe(Effect.provideService(SecureRandom.SecureRandom, random)),
    );
    return yield* store.upsert(
      {
        organizationId: by.organizationId,
        id,
        harness: input.harness,
        version: input.version,
        model: input.model,
        text: input.text,
        digest: hex,
        clientId: by.clientId,
      },
      perOrganization,
    );
  });

  const list = Effect.fn("SystemPrompts.list")(function* (member: MemberAccess.Member) {
    return yield* store.list(member.membership.id);
  });

  const get = Effect.fn("SystemPrompts.get")(function* (member: MemberAccess.Member, id: SystemPrompt.CapturedId) {
    const found = yield* store.find({ organizationId: member.membership.id, id });
    if (Option.isNone(found)) {
      return yield* new SystemPrompt.CapturedNotFound({ id });
    }
    return found.value;
  });

  const remove = Effect.fn("SystemPrompts.remove")(function* (
    member: MemberAccess.Member,
    id: SystemPrompt.CapturedId,
  ) {
    yield* MemberAccess.requireManager(member, "Only owners and admins delete captured system prompts");
    if (!(yield* store.delete({ organizationId: member.membership.id, id }))) {
      return yield* new SystemPrompt.CapturedNotFound({ id });
    }
  });

  return SystemPrompts.of({ capture, list, get, remove });
});

export const SystemPromptsLive = Layer.effect(SystemPrompts, makeSystemPrompts()).pipe(
  Layer.provide(SecureRandom.layerWebCrypto),
  Layer.provide(Digest.layerWebCrypto),
);
