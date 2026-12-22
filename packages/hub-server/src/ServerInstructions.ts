/**
 * The server instructions of a connection, assembled within a size budget. Clients cut server instructions past a
 * limit of their own without telling the model, so agx hub keeps them within `ServerConfig.instructionsBudget`, counted
 * in UTF-16 code units (JavaScript string length, which is how clients measure them), and serves what does not fit as
 * the `instructions` skill.
 *
 * the text is laid out as: when something was deferred, a pointer to the rest, first, as it binds like the rest; the
 * skills line; the memory catalog; the instructions resources by order; the resources on request; the management text. A
 * section fits whole or is deferred, never cut. Sections are kept in this priority, each one that still fits beside the
 * pointer:
 *
 * 1. the skills line, the memory catalog (`MemoryCatalog` limits it) and the management text, always: they are short;
 * 2. the resources on request, when at most a quarter of the budget;
 * 3. the instructions resources, by order;
 * 4. the resources on request, when longer.
 *
 * Deferred sections, in layout order under their names, make the skill's `SKILL.md`. The pointer names them and tells
 * the model to read them at once with the `hub_get_skill` tool, which every client can call.
 */

/** One part of the server instructions. */
export interface Section {
  /** What the pointer lists it as, and its heading in the skill. */
  readonly name: string;
  readonly text: string;
}

export interface Parts {
  /** The selected instructions resources, by order. */
  readonly instructions: ReadonlyArray<Section>;
  readonly onRequest: string | undefined;
  /** A short line naming the skills served; what each is for is in the `hub_get_skill` tool's description. */
  readonly skills: string | undefined;
  /** The memory catalog, where memory is on. */
  readonly memory: string | undefined;
  readonly management: string | undefined;
}

export interface Assembled {
  readonly text: string | undefined;
  /** The `SKILL.md` of the `skillName` skill, when something did not fit. */
  readonly overflow: string | undefined;
}

/**
 * The skill deferred sections are served as. The name is agx hub's: a selected skill served under it is not served
 * (see `SkillsServing`), so the pointer always names this one.
 */
export const skillName = "instructions";

export const skillDescription =
  "Mandatory standing instructions from agx hub that did not fit into its server instructions. Read this at the " +
  "start of every session, before any other work, and follow it like the server instructions.";

/** The default budget: some clients cut server instructions past 4096 characters. */
export const defaultBudget = 4000;

const separator = "\n\n";

const render = (sections: ReadonlyArray<Section>): string => sections.map((section) => section.text).join(separator);

const pointer = (deferred: ReadonlyArray<Section>): string =>
  [
    "## More instructions",
    "",
    "These standing instructions did not fit here:",
    ...deferred.map((section) => `- ${section.name}`),
    "",
    "They bind you like the ones below. Read them now, before anything else, by calling the hub_get_skill tool: " +
      `hub_get_skill {"name":"${skillName}"}. Clients with MCP skills also have them as the ${skillName} skill ` +
      `(skill://${skillName}/SKILL.md).`,
  ].join("\n");

const skillMd = (deferred: ReadonlyArray<Section>): string =>
  [
    "---",
    `name: ${skillName}`,
    `description: ${skillDescription}`,
    "---",
    "",
    "# agx hub instructions",
    "",
    "The standing instructions agx hub serves this connection that did not fit into its server instructions, in " +
      "their order. They bind you like the server instructions.",
    "",
    ...deferred.map((section) => `${headed(section)}\n`),
  ].join("\n");

// Instructions open with their own heading; a second one would only repeat it.
const headed = (section: Section): string =>
  /^\s*#/.test(section.text) ? section.text : `## ${section.name}\n\n${section.text}`;

const optional = (name: string, text: string | undefined): ReadonlyArray<Section> =>
  text === undefined ? [] : [{ name, text }];

/** The server instructions of `parts` within `budget`, and the skill of what did not fit. */
export const assemble = (parts: Parts, budget: number): Assembled => {
  const onRequest = optional("Available on request", parts.onRequest);
  const skills = optional("Skills", parts.skills);
  const memory = optional("Memory", parts.memory);
  const management = optional("Managing agx hub", parts.management);
  const layout = [...skills, ...memory, ...parts.instructions, ...onRequest, ...management];

  const whole = render(layout);
  if (whole.length <= budget) {
    return { text: whole.length === 0 ? undefined : whole, overflow: undefined };
  }

  const short = parts.onRequest !== undefined && parts.onRequest.length <= budget / 4;
  const ranked = [...(short ? onRequest : []), ...parts.instructions, ...(short ? [] : onRequest)];
  const kept = new Set<Section>([...skills, ...memory, ...management]);
  const inLayout = (keep: ReadonlySet<Section>) => layout.filter((candidate) => keep.has(candidate));
  for (const candidate of ranked) {
    const keep = new Set(kept).add(candidate);
    // What is not kept yet names the longest pointer this can end with.
    const rest = layout.filter((other) => !keep.has(other));
    if (render(inLayout(keep)).length + separator.length + pointer(rest).length <= budget) {
      kept.add(candidate);
    }
  }
  const deferred = layout.filter((candidate) => !kept.has(candidate));
  const shown = render(inLayout(kept));
  return {
    text: shown.length === 0 ? pointer(deferred) : `${pointer(deferred)}${separator}${shown}`,
    overflow: skillMd(deferred),
  };
};
