import type { Skill } from "@opencode/schema/skill";
import * as Context from "effect/Context";
import type * as Effect from "effect/Effect";

import type { IntegrationError } from "./error.ts";
import type { SkillTree } from "./schema.ts";

export class SkillDeployer extends Context.Service<
  SkillDeployer,
  {
    readonly prepare: (tree: SkillTree) => Effect.Effect<Skill.Info, IntegrationError>;
  }
>()("agx-opencode/SkillDeployer") {}
