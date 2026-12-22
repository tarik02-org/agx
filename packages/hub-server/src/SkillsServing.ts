import type * as Selection from "@agx-hub/domain/Selection";
import type * as Session from "@agx-hub/domain/Session";
import type * as McpServer from "@agx-hub/mcp/McpServer";
import type * as McpSkills from "@agx-hub/mcp/McpSkills";
import * as Context from "effect/Context";
import type * as Effect from "effect/Effect";
import type * as SkillSources from "./SkillSources.ts";

/** What the skills of a request add to it: the Skills extension and the fallback tools. */
export interface Served {
  readonly skills: McpSkills.Skills<never> | undefined;
  readonly tools: ReadonlyArray<McpServer.Tool<never>>;
}

/** A skill of agx hub's own, a `SKILL.md` alone. Its name is agx hub's: a selected skill served under it is not served. */
export interface OwnSkill {
  readonly name: string;
  readonly description: string;
  readonly skillMd: string;
}

/** The skills of a selection, ready to serve once the server instructions say what did not fit into them. */
export interface Prepared {
  /** A line naming the skills, for the server instructions; the `hub_get_skill` tool's description says what each is for. */
  readonly line: string | undefined;
  /**
   * The skills served, with `overflow`, when set, as the `SKILL.md` of the `ServerInstructions.skillName` skill.
   */
  readonly serve: (overflow: string | undefined) => Effect.Effect<Served>;
}

/**
 * Clients cut tool descriptions past a limit of their own (2048 characters in some), so the catalog in `hub_get_skill`'s
 * cuts skill descriptions shorter until it fits, down to names alone.
 */
const catalogBudget = 2000;

const getSkillLead =
  "Returns a skill's SKILL.md instructions and the list of its other files, which hub_get_skill_file reads. When a task " +
  "matches one of these skills, load it before starting and follow it:";

/** `description` within `cut` characters, ending at a word where it can. */
const shortened = (description: string, cut: number): string => {
  if (description.length <= cut) {
    return description;
  }
  const head = description.slice(0, cut - 3);
  const space = head.lastIndexOf(" ");
  return `${space > cut / 2 ? head.slice(0, space) : head}...`;
};

/**
 * `hub_get_skill`'s description: what it does, then one line per skill, with descriptions cut to the longest length that
 * keeps it within `catalogBudget`, down to names alone.
 */
export const getSkillDescription = (skills: ReadonlyArray<{ readonly name: string; readonly description: string }>) => {
  const describe = (cut: number) =>
    [
      getSkillLead,
      ...skills.map((skill) => {
        const description = skill.description.replaceAll(/\s+/g, " ").trim();
        return cut === 0 || description === "" ? `- ${skill.name}` : `- ${skill.name}: ${shortened(description, cut)}`;
      }),
    ].join("\n");
  let cut = 200;
  while (cut >= 20 && describe(cut).length > catalogBudget) {
    cut -= 5;
  }
  return describe(cut >= 20 ? cut : 0);
};

/** Serves the skills of a connection's selection, their locked versions from the blob store, and the given ones of agx hub's `own`. */
export class SkillsServing extends Context.Service<
  SkillsServing,
  {
    readonly forSelection: (
      organizationId: Session.OrganizationId | null,
      selection: Selection.Selection,
      own?: ReadonlyArray<OwnSkill>,
    ) => Effect.Effect<Prepared, SkillSources.Failure>;
  }
>()("@agx-hub/server/SkillsServing") {}
