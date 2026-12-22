import { describe, expect, it } from "@effect/vitest";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Effect from "effect/Effect";
import { makeServerConfig } from "../src/ServerConfigLive.ts";
import * as ServerInstructions from "../src/ServerInstructions.ts";
import * as SkillsServing from "../src/SkillsServing.ts";

const section = (name: string, length: number): ServerInstructions.Section => ({
  name,
  text: `${name}:${"x".repeat(length - name.length - 1)}`,
});

const parts = (
  instructions: ReadonlyArray<ServerInstructions.Section>,
  rest: Partial<Omit<ServerInstructions.Parts, "instructions">> = {},
): ServerInstructions.Parts => ({
  instructions,
  onRequest: undefined,
  skills: undefined,
  management: undefined,
  memory: undefined,
  ...rest,
});

describe("ServerInstructions.assemble", () => {
  it("serves everything when it fits, with no skill", () => {
    const assembled = ServerInstructions.assemble(
      parts([section("Style", 100), section("Notes", 100)], { skills: "## Skills", management: "Manage." }),
      1000,
    );
    expect(assembled.overflow).toBeUndefined();
    expect(assembled.text).toBe(
      ["## Skills", section("Style", 100).text, section("Notes", 100).text, "Manage."].join("\n\n"),
    );
    expect(ServerInstructions.assemble(parts([]), 1000)).toEqual({ text: undefined, overflow: undefined });
  });

  it("keeps whole instructions in order within the budget and defers the rest to the skill", () => {
    const first = section("First", 500);
    const second = section("Second", 500);
    const third = section("Third", 300);
    const fourth = section("Fourth", 900);
    const skills = "## Skills\n\nagx hub serves the skills alpha, beta.";
    const assembled = ServerInstructions.assemble(
      parts([first, second, third, fourth], { skills, management: "Manage agx hub." }),
      1500,
    );
    const text = assembled.text ?? "";
    expect(text.length).toBeLessThanOrEqual(1500);
    // the pointer leads; the first two fit; the third after them would crowd out the pointer
    expect(
      text.startsWith("## More instructions\n\nThese standing instructions did not fit here:\n- Third\n- Fourth\n"),
    ).toBe(true);
    expect(text).toContain('hub_get_skill {"name":"instructions"}');
    expect(text.endsWith(`\n\n${skills}\n\n${first.text}\n\n${second.text}\n\nManage agx hub.`)).toBe(true);

    const skill = assembled.overflow ?? "";
    expect(skill.startsWith("---\nname: instructions\ndescription: Mandatory standing instructions")).toBe(true);
    expect(skill).not.toContain(first.text);
    expect(skill.indexOf(`## Third\n\n${third.text}`)).toBeGreaterThan(0);
    expect(skill.indexOf(`## Fourth\n\n${fourth.text}`)).toBeGreaterThan(skill.indexOf("## Third"));
    expect(skill).not.toContain(skills);
  });

  it("fits a later instruction when an earlier one is too long", () => {
    const huge = section("Huge", 5000);
    const small = section("Small", 200);
    const assembled = ServerInstructions.assemble(parts([huge, small]), 1500);
    expect(assembled.text?.startsWith("## More instructions")).toBe(true);
    expect(assembled.text?.endsWith(`\n\n${small.text}`)).toBe(true);
    expect(assembled.text).toContain("- Huge\n");
    expect(assembled.overflow).toContain(huge.text);
    expect(assembled.overflow).not.toContain(small.text);
  });

  it("keeps a short list of what is on request ahead of the instructions", () => {
    const onRequest = "These are available on request:\n- jira";
    const assembled = ServerInstructions.assemble(parts([section("Long", 2000)], { onRequest }), 1500);
    expect(assembled.text?.endsWith(`\n\n${onRequest}`)).toBe(true);
    expect(assembled.overflow).toContain("## Long");
  });

  it("adds no heading above an instruction that opens with its own", () => {
    const headed = { name: "Search", text: `## Search\n\n${"x".repeat(2000)}` };
    const assembled = ServerInstructions.assemble(parts([headed]), 1500);
    expect(assembled.overflow).toContain(headed.text);
    expect(assembled.overflow).not.toContain("## Search\n\n## Search");
  });

  it("serves everything without overflow when the budget is unbounded", () => {
    const first = section("First", 3000);
    const second = section("Second", 3000);
    const assembled = ServerInstructions.assemble(parts([first, second]), Number.POSITIVE_INFINITY);
    expect(assembled.overflow).toBeUndefined();
    expect(assembled.text).toBe(`${first.text}\n\n${second.text}`);
  });
});

const budgetFrom = (env: Record<string, string>) =>
  makeServerConfig().pipe(
    Effect.map((config) => config.instructionsBudget),
    Effect.provide(ConfigProvider.layer(ConfigProvider.fromUnknown(env))),
  );

describe("ServerConfig.instructionsBudget", () => {
  it.effect("defaults to 4000 and reads AGX_HUB_INSTRUCTIONS_BUDGET", () =>
    Effect.gen(function* () {
      expect(yield* budgetFrom({})).toBe(4000);
      expect(yield* budgetFrom({ AGX_HUB_INSTRUCTIONS_BUDGET: "12000" })).toBe(12_000);
      const error = yield* Effect.flip(budgetFrom({ AGX_HUB_INSTRUCTIONS_BUDGET: "200" }));
      expect(error._tag).toBe("ConfigError");
    }),
  );
});

describe("SkillsServing.getSkillDescription", () => {
  it("cuts skill descriptions as little as fits the budget, at a word", () => {
    const skills = Array.from({ length: 34 }, (_, index) => ({
      name: `skill-${index}`,
      description: `Does the thing number ${index} whenever a task asks for it, in every way it can be done.`,
    }));
    const description = SkillsServing.getSkillDescription(skills);
    expect(description.length).toBeLessThanOrEqual(2000);
    expect(description).toContain("- skill-0: Does the thing");
    expect(description).toContain("- skill-33: Does the thing");
    expect(description).toMatch(/- skill-0: [^\n]* [a-z]+\.\.\.\n/);

    const few = SkillsServing.getSkillDescription(skills.slice(0, 2));
    expect(few).toContain(`- skill-1: ${skills[1]?.description}`);
  });
});
