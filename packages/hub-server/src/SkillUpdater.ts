import * as Config from "effect/Config";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schedule from "effect/Schedule";
import * as SkillSources from "./SkillSources.ts";

/**
 * The auto-update worker: checks every source that tracks a branch or semver range once per `interval` (the first
 * check right at start) and imports what moved. Every replica runs it; the per-source advisory lock in
 * `SkillSources.check` makes one of them do each source's work while the others skip it. A failed round is logged
 * and the next one runs on schedule.
 */
export const run = Effect.fn("SkillUpdater.run")(function* (
  interval: Duration.Input,
): Effect.fn.Return<never, never, SkillSources.SkillSources> {
  const sources = yield* SkillSources.SkillSources;
  return yield* sources.checkAll.pipe(
    Effect.catchCause((cause) => Effect.logError("Skill update round failed", cause)),
    Effect.repeat(Schedule.spaced(interval)),
    Effect.andThen(Effect.never),
  );
});

/** Runs the worker for the lifetime of the layer, every `AGX_HUB_SKILL_UPDATE_INTERVAL` (default 1 hour; `0 seconds` disables). */
export const layer: Layer.Layer<never, Config.ConfigError, SkillSources.SkillSources> = Layer.effectDiscard(
  Effect.gen(function* () {
    const interval = yield* Config.Duration("AGX_HUB_SKILL_UPDATE_INTERVAL").pipe(
      Config.withDefault(Duration.hours(1)),
    );
    if (Duration.isZero(interval)) {
      return yield* Effect.logInfo("Skill auto-updates are off (AGX_HUB_SKILL_UPDATE_INTERVAL is zero)");
    }
    yield* Effect.forkScoped(run(interval));
  }),
);
