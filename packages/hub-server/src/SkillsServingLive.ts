import * as Skill from "@agx-hub/domain/Skill";
import type * as Selection from "@agx-hub/domain/Selection";
import type * as Session from "@agx-hub/domain/Session";
import * as McpError from "@agx-hub/mcp/McpError";
import * as McpSchema from "@agx-hub/mcp/McpSchema";
import * as McpServer from "@agx-hub/mcp/McpServer";
import * as McpSkills from "@agx-hub/mcp/McpSkills";
import * as Digest from "effect/crypto/Digest";
import * as Effect from "effect/Effect";
import * as Base64 from "effect/encoding/Base64";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as BlobStore from "./BlobStore.ts";
import * as SelectionEngine from "./SelectionEngine.ts";
import * as ServerInstructions from "./ServerInstructions.ts";
import * as SkillSources from "./SkillSources.ts";
import * as Unexpected from "./Unexpected.ts";
import { SkillsServing, getSkillDescription } from "./SkillsServing.ts";
import type { OwnSkill, Prepared, Served } from "./SkillsServing.ts";

const none: Served = { skills: undefined, tools: [] };

/** A source's skill as served: under `servedName`, which its frontmatter carries too. */
interface ServedAs extends SkillSources.ServedSkill {
  readonly servedName: string;
}

/**
 * The skill as served under `name`: a served name other than its own goes into its frontmatter too, which the Skills
 * extension requires to match the `skill://<name>/` directory; its `SKILL.md` is served renamed as well
 * (`renamedSkillMd`). `name` stays the source's own.
 */
const servedAs = (skill: SkillSources.ServedSkill, name: string): ServedAs => ({
  ...skill,
  servedName: name,
  frontmatter: skill.name === name ? skill.frontmatter : { ...skill.frontmatter, name },
});

/** Names the skills where models read first, pointing to the catalog in the `hub_get_skill` tool's description. */
export const instructionsOf = (names: ReadonlyArray<string>): string =>
  [
    "## Skills",
    "",
    `agx hub serves the skills ${names.join(", ")}. When a task matches one, ` +
      "load it before starting with the hub_get_skill tool, whose description says what each is for, and follow it.",
  ].join("\n");

const NameParameters = Schema.Struct({
  name: Schema.String.annotate({ description: "The skill's name, as this tool's description lists it" }),
});

const FileParameters = Schema.Struct({
  name: Schema.String.annotate({ description: "The skill's name" }),
  path: Schema.String.annotate({ description: "The file's path inside the skill, e.g. references/guide.md" }),
});

const SkillListing = Schema.Struct({
  skills: Schema.Array(Schema.Struct({ name: Schema.String, description: Schema.String, uri: Schema.String })),
});

const SkillOverview = Schema.Struct({
  name: Schema.String,
  description: Schema.String,
  uri: Schema.String,
  files: Schema.Array(Schema.Struct({ path: Schema.String, size: Schema.Finite })),
});

const encodeSkillListing = Schema.encodeEffect(SkillListing);
const encodeSkillOverview = Schema.encodeEffect(SkillOverview);

const unknown = (tool: string, name: string) =>
  McpError.toolError(tool, `No skill named ${name}; hub_list_skills shows the skills served`);

/** A `SKILL.md` agx hub writes itself (a renamed one, or the instructions skill), with its SHA-256. */
interface WrittenFile {
  readonly bytes: Uint8Array;
  readonly sha256: string;
}

/** A skill as the listings show it, whatever it is served from. */
interface Listed {
  readonly name: string;
  readonly description: string;
  readonly frontmatter: McpSkills.Frontmatter;
  readonly files: Effect.Effect<ReadonlyArray<McpSkills.SkillFile>, SkillSources.Failure>;
}

export const makeSkillsServing = Effect.fn("makeSkillsServing")(function* () {
  const sources = yield* SkillSources.SkillSources;
  const digest = yield* Digest.Digest;

  const written = Effect.fn("SkillsServing.written")(function* (text: string) {
    const bytes = new TextEncoder().encode(text);
    const sha256 = yield* digest.digestHex(Digest.sha256, bytes);
    return { bytes, sha256 } satisfies WrittenFile;
  });

  /** The stored `SKILL.md` of a skill served under another name, with that name as its frontmatter name. */
  const renamedSkillMd = Effect.fn("SkillsServing.renamedSkillMd")(function* (skill: ServedAs) {
    const manifest = yield* sources.manifest(skill.manifestHash);
    const file = manifest.files.find((candidate) => candidate.path === "SKILL.md");
    const bytes = file === undefined ? Option.none() : yield* sources.blob(BlobStore.BlobHash.make(file.hash));
    const text = Option.flatMap(bytes, McpSkills.decodeText);
    if (Option.isNone(text)) {
      return Option.none<WrittenFile>();
    }
    // Clients check that a `SKILL.md`'s frontmatter name matches its entry; frontmatter that is no YAML mapping is
    // served as it is.
    const renamed = Skill.renameSkillMd(text.value, skill.servedName).pipe(Option.getOrElse(() => text.value));
    return Option.some(yield* written(renamed));
  });

  /** The skills of `entries` (with whether each is renamed), agx hub's `own`, and `overflow` as the instructions skill. */
  const serve = Effect.fn("SkillsServing.serve")(function* (
    entries: ReadonlyArray<{ readonly skill: ServedAs; readonly aliased: boolean }>,
    own: ReadonlyArray<OwnSkill>,
    overflow: string | undefined,
  ) {
    const served = entries.map((entry) => entry.skill);
    const ownSkills = yield* Effect.forEach(
      [
        ...(overflow === undefined
          ? []
          : [
              {
                name: ServerInstructions.skillName,
                description: ServerInstructions.skillDescription,
                skillMd: overflow,
              },
            ]),
        ...own,
      ],
      (skill) => Effect.map(written(skill.skillMd), (file) => ({ ...skill, file })),
    );
    if (served.length === 0 && ownSkills.length === 0) {
      return none;
    }

    // A renamed skill's SKILL.md carries its served name, with the digest and size of those bytes.
    const renamed = new Map<string, Effect.Effect<Option.Option<WrittenFile>, SkillSources.Failure>>();
    for (const { skill, aliased } of entries) {
      if (aliased) {
        renamed.set(skill.servedName, yield* Effect.cached(renamedSkillMd(skill)));
      }
    }
    const renamedOf = (name: string) => renamed.get(name) ?? Effect.succeedNone;

    const byName = new Map(served.map((skill) => [skill.servedName, skill] as const));
    const listed: ReadonlyArray<Listed> = [
      ...ownSkills.map(({ name, description, file }): Listed => ({
        name,
        description,
        frontmatter: { name, description },
        files: Effect.succeed([{ path: "SKILL.md", sha256: file.sha256, size: file.bytes.byteLength }]),
      })),
      ...served.map((skill): Listed => ({
        name: skill.servedName,
        description: skill.description,
        frontmatter: skill.frontmatter,
        files: Effect.gen(function* () {
          const manifest = yield* sources.manifest(skill.manifestHash);
          const skillMd = yield* renamedOf(skill.servedName);
          return manifest.files.map((file) =>
            file.path === "SKILL.md" && Option.isSome(skillMd)
              ? { path: file.path, sha256: skillMd.value.sha256, size: skillMd.value.bytes.byteLength }
              : { path: file.path, sha256: file.hash, size: file.size },
          );
        }),
      })),
    ];
    const listedByName = new Map(listed.map((skill) => [skill.name, skill] as const));

    const list = yield* Effect.cached(
      Effect.forEach(listed, (skill) =>
        Effect.map(skill.files, (files): McpSkills.Skill => ({
          name: skill.name,
          frontmatter: skill.frontmatter,
          files,
        })),
      ),
    );
    const fileOf = Effect.fn("SkillsServing.fileOf")(function* (name: string, path: string) {
      const skill = byName.get(name);
      if (skill === undefined) {
        return Option.none();
      }
      const manifest = yield* sources.manifest(skill.manifestHash);
      return Option.fromUndefinedOr(manifest.files.find((file) => file.path === path));
    });
    const stored = (name: string, path: string) =>
      Effect.flatMap(fileOf(name, path), (file) =>
        Option.isNone(file) ? Effect.succeedNone : sources.blob(BlobStore.BlobHash.make(file.value.hash)),
      );
    const read = (name: string, path: string): Effect.Effect<Option.Option<Uint8Array>, SkillSources.Failure> => {
      const written = ownSkills.find((skill) => skill.name === name);
      if (written !== undefined) {
        return path === "SKILL.md" ? Effect.succeedSome(written.file.bytes) : Effect.succeedNone;
      }
      return path === "SKILL.md"
        ? Effect.flatMap(renamedOf(name), (skillMd) =>
            Option.isSome(skillMd) ? Effect.succeedSome(skillMd.value.bytes) : stored(name, path),
          )
        : stored(name, path);
    };

    const listSkills = McpServer.tool({
      name: "hub_list_skills",
      title: "List skills",
      description:
        "Lists the skills agx hub serves this connection, with what each is for. Load one with hub_get_skill before a task it fits.",
      annotations: { readOnlyHint: true, idempotentHint: true },
      parameters: Schema.Struct({}),
      handler: () =>
        Effect.gen(function* () {
          const value = {
            skills: listed.map((skill) => ({
              name: skill.name,
              description: skill.description,
              uri: McpSkills.uriOf(skill.name, "SKILL.md"),
            })),
          };
          const text = value.skills.map((skill) => `- ${skill.name}: ${skill.description}`).join("\n");
          return {
            content: [McpSchema.text(text)],
            structuredContent: yield* encodeSkillListing(value),
          };
        }).pipe(Unexpected.orDie),
    });

    const getSkill = McpServer.tool({
      name: "hub_get_skill",
      title: "Get skill",
      description: getSkillDescription([
        ...served.map((skill) => ({ name: skill.servedName, description: skill.description })),
        ...own,
      ]),
      annotations: { readOnlyHint: true, idempotentHint: true },
      parameters: NameParameters,
      handler: ({ name }) =>
        Effect.gen(function* () {
          const skill = listedByName.get(name);
          if (skill === undefined) {
            return yield* unknown("hub_get_skill", name);
          }
          const skillMd = yield* read(name, "SKILL.md");
          const text = Option.flatMap(skillMd, McpSkills.decodeText);
          const files = (yield* skill.files).map((file) => ({ path: file.path, size: file.size }));
          const listing = files.map((file) => `- ${file.path} (${file.size} bytes)`).join("\n");
          const overview = {
            name,
            description: skill.description,
            uri: McpSkills.uriOf(name, "SKILL.md"),
            files,
          };
          return {
            content: [
              McpSchema.text(Option.getOrElse(text, () => "")),
              McpSchema.text(`Files of skill ${name}:\n${listing}`),
            ],
            structuredContent: yield* encodeSkillOverview(overview),
          };
        }).pipe(Unexpected.orDie),
    });

    const getSkillFile = McpServer.tool({
      name: "hub_get_skill_file",
      title: "Get skill file",
      description: "Returns one file of a skill, by its path inside the skill as hub_get_skill lists it.",
      annotations: { readOnlyHint: true, idempotentHint: true },
      parameters: FileParameters,
      handler: ({ name, path }) =>
        Effect.gen(function* () {
          if (!listedByName.has(name)) {
            return yield* unknown("hub_get_skill_file", name);
          }
          const bytes = yield* read(name, path);
          if (Option.isNone(bytes)) {
            return yield* McpError.toolError("hub_get_skill_file", `Skill ${name} has no file ${path}`);
          }
          const text = McpSkills.decodeText(bytes.value);
          const uri = McpSkills.uriOf(name, path);
          const mimeType = McpSkills.mimeTypeOf(path);
          return {
            content: [
              Option.isSome(text)
                ? McpSchema.text(text.value)
                : { type: "resource", resource: { uri, mimeType, blob: Base64.encode(bytes.value) } },
            ],
          };
        }).pipe(Unexpected.orDie),
    });

    // The Skills extension's handlers are an edge, as the tools are.
    const skills: McpSkills.Skills<never> = {
      list: Unexpected.orDie(list),
      read: (name, path) => Unexpected.orDie(read(name, path)),
    };
    const result: Served = { skills, tools: [listSkills, getSkill, getSkillFile] };
    return result;
  });

  const forSelection = Effect.fn("SkillsServing.forSelection")(function* (
    organizationId: Session.OrganizationId | null,
    selection: Selection.Selection,
    own: ReadonlyArray<OwnSkill> = [],
  ) {
    const names = SelectionEngine.servedSkillsOf(selection);
    const found = organizationId === null || names.length === 0 ? [] : yield* sources.served(organizationId, names);
    // The names of agx hub's own skills are its own: a selected skill served under one would shadow it or be shadowed.
    const reserved = new Set([ServerInstructions.skillName, ...own.map((skill) => skill.name)]);
    const entries = names.flatMap((name) => {
      if (reserved.has(name.servedName)) {
        return [];
      }
      const skill = found.find(
        (candidate) => candidate.sourceId === name.sourceId && candidate.name === name.skillName,
      );
      return skill === undefined
        ? []
        : [{ skill: servedAs(skill, name.servedName), aliased: name.servedName !== name.skillName }];
    });
    const listed = [...entries.map((entry) => entry.skill.servedName), ...own.map((skill) => skill.name)];
    const prepared: Prepared = {
      line: listed.length === 0 ? undefined : instructionsOf(listed),
      serve: (overflow) => serve(entries, own, overflow),
    };
    return prepared;
  });

  return SkillsServing.of({ forSelection });
});

export const SkillsServingLive: Layer.Layer<SkillsServing, never, SkillSources.SkillSources> = Layer.effect(
  SkillsServing,
  makeSkillsServing(),
).pipe(Layer.provide(Digest.layerWebCrypto));
