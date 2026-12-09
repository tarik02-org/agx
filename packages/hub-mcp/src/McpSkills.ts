/**
 * The MCP Skills extension (`io.modelcontextprotocol/skills`): skills agx hub serves, as `skills/list`, `skills/get`
 * and `skill://<name>/<path>` resources, through the SDK's `SkillsExtension` over a source computed per request.
 *
 * Also the SDK's `SKILL.md` frontmatter parser and entry rules, so an import checks a skill exactly as serving it will.
 */
import * as UrlPath from "@agx-hub/domain/UrlPath";
import type { McpServer as SdkMcpServer, Resource as SdkResource, ServerContext } from "@modelcontextprotocol/server";
import type { Skill as SdkSkill, SkillReadResult, SkillSource } from "@modelcontextprotocol/server/ext/skills";
import {
  SKILLS_EXTENSION_ID,
  SkillCatalogError,
  SkillsExtension,
  skillEntry,
} from "@modelcontextprotocol/server/ext/skills";
import type * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Base64 from "effect/encoding/Base64";
import * as Option from "effect/Option";
import * as Order from "effect/Order";
import * as Schema from "effect/Schema";
import type * as McpSchema from "./McpSchema.ts";

/** A `SKILL.md` frontmatter as JSON, verbatim. */
export const Frontmatter = Schema.Record(Schema.String, Schema.Json);
export type Frontmatter = typeof Frontmatter.Type;

const Described = Schema.Struct({ description: Schema.String });
const decodeDescribed = Schema.decodeUnknownOption(Described);

/** The frontmatter's `description`, or `""` when it has none. */
export const descriptionOf = (frontmatter: Frontmatter): string =>
  Option.match(decodeDescribed(frontmatter), { onNone: () => "", onSome: (described) => described.description });

/** One file of a served skill; `path` is relative to the skill's directory and `sha256` is lowercase hex. */
export interface SkillFile {
  readonly path: string;
  readonly sha256: string;
  readonly size: number;
}

/** A skill as served: its name (also its directory), its `SKILL.md` frontmatter verbatim, and its complete manifest. */
export interface Skill {
  readonly name: string;
  readonly frontmatter: Frontmatter;
  readonly files: ReadonlyArray<SkillFile>;
}

/**
 * The skills one request is served. `list` and `read` run only when a client asks for them, so a request that only
 * calls a tool does not load manifests.
 */
export interface Skills<R> {
  readonly list: Effect.Effect<ReadonlyArray<Skill>, never, R>;
  /** A file's bytes; `None` when the skill or the file is not served. */
  readonly read: (name: string, path: string) => Effect.Effect<Option.Option<Uint8Array>, never, R>;
}

/** The URI scheme and root of every skill resource. */
export const baseUri = "skill://";

/** The `skill://index.json` discovery index: every served skill's name, description and `SKILL.md` URI. */
export const indexUri = `${baseUri}index.json`;

/** `skill://<name>/<path>`, each path segment percent-encoded. */
export const uriOf = (name: string, path: string): string =>
  UrlPath.make`${UrlPath.raw(baseUri)}${name}/${UrlPath.segments(path)}`;

/** The skill name and file path a `skill://` URI names; `None` for anything else, including `index.json`. */
export const parseUri = (uri: string): Option.Option<{ readonly name: string; readonly path: string }> => {
  if (!uri.startsWith(baseUri)) {
    return Option.none();
  }
  const rest = uri.slice(baseUri.length).split("#")[0] ?? "";
  const segments = rest.split("/");
  const [name, ...path] = segments;
  if (name === undefined || name.length === 0 || path.length === 0) {
    return Option.none();
  }
  const decoded: Array<string> = [];
  for (const segment of path) {
    // A malformed escape names nothing served.
    const value = Option.liftThrowable(decodeURIComponent)(segment);
    if (Option.isNone(value) || value.value.length === 0 || value.value === "." || value.value === "..") {
      return Option.none();
    }
    decoded.push(value.value);
  }
  return Option.some({ name, path: decoded.join("/") });
};

// The SDK picks MIME types from the same catalog (`mimeTypeFor` in its skills extension) but does not export it.
const mimeTypes = new Map(
  Object.entries({
    md: "text/markdown",
    markdown: "text/markdown",
    txt: "text/plain",
    json: "application/json",
    yaml: "application/yaml",
    yml: "application/yaml",
    py: "text/x-python",
    sh: "application/x-sh",
    js: "text/javascript",
    mjs: "text/javascript",
    ts: "text/typescript",
    html: "text/html",
    css: "text/css",
    csv: "text/csv",
    xml: "application/xml",
    svg: "image/svg+xml",
    png: "image/png",
    jpg: "image/jpeg",
    jpeg: "image/jpeg",
    gif: "image/gif",
    webp: "image/webp",
    pdf: "application/pdf",
  }),
);

/** The MIME type of a file by its extension, as the SDK's catalogs pick it. */
export const mimeTypeOf = (path: string): string => {
  const name = path.slice(path.lastIndexOf("/") + 1);
  const dot = name.lastIndexOf(".");
  return dot <= 0
    ? "application/octet-stream"
    : (mimeTypes.get(name.slice(dot + 1).toLowerCase()) ?? "application/octet-stream");
};

/** `bytes` as text when they are valid UTF-8; `None` for binary content. */
export const decodeText = (bytes: Uint8Array): Option.Option<string> =>
  Option.liftThrowable(() => new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes))();

const toEntry = (skill: Skill): SdkSkill => ({
  uri: uriOf(skill.name, "SKILL.md"),
  // SAFETY: the frontmatter is the SDK parser's own output (see `parseFrontmatter`), stored and read back as JSON.
  frontmatter: { ...skill.frontmatter } as SdkSkill["frontmatter"],
  resources: skill.files
    .map((file) => ({ uri: uriOf(skill.name, file.path), digest: `sha256:${file.sha256}`, size: file.size }))
    .toSorted(Order.mapInput(Order.String, (entry) => entry.uri)),
});

const IndexEntry = Schema.Struct({
  name: Schema.String,
  type: Schema.Literal("skill-md"),
  description: Schema.String,
  url: Schema.String,
});
const IndexJson = Schema.fromJsonString(Schema.Struct({ skills: Schema.Array(IndexEntry) }));
const encodeIndexJson = Schema.encodeEffect(IndexJson);

/** The `skill://index.json` document: the skills' names, descriptions and `SKILL.md` URIs. */
export const indexOf = Effect.fn("McpSkills.indexOf")(function* (skills: ReadonlyArray<Skill>) {
  return yield* encodeIndexJson({
    skills: skills.map((skill) => ({
      name: skill.name,
      type: "skill-md" as const,
      description: descriptionOf(skill.frontmatter),
      url: uriOf(skill.name, "SKILL.md"),
    })),
  });
});

/** The `resources/list` entries of `skills`: the index, then each skill's `SKILL.md`. */
export const listResources = Effect.fn("McpSkills.listResources")(function* <R>(
  skills: Skills<R>,
): Effect.fn.Return<ReadonlyArray<McpSchema.Resource>, never, R> {
  const all = yield* skills.list;
  return [
    { uri: indexUri, name: "index.json", title: "Skill index", mimeType: "application/json" },
    ...all.map((skill): McpSchema.Resource => ({
      uri: uriOf(skill.name, "SKILL.md"),
      name: skill.name,
      description: descriptionOf(skill.frontmatter),
      mimeType: "text/markdown",
    })),
  ];
});

/** The resource template every skill file is read through, as the extension registers it. */
export const template: McpSchema.ResourceTemplate = {
  uriTemplate: `${baseUri}{+path}`,
  name: SKILLS_EXTENSION_ID,
  title: "Skill files",
};

/** A text file's text, or a binary file's bytes, with its MIME type; `undefined` when nothing is served there. */
const readFile = Effect.fn("McpSkills.readFile")(function* <R>(
  skills: Skills<R>,
  uri: string,
): Effect.fn.Return<SkillReadResult | undefined, Schema.SchemaError, R> {
  if (uri === indexUri) {
    return { text: yield* indexOf(yield* skills.list), mimeType: "application/json" };
  }
  const parsed = parseUri(uri);
  if (Option.isNone(parsed)) {
    return undefined;
  }
  const { name, path } = parsed.value;
  const bytes = yield* skills.read(name, path);
  if (Option.isNone(bytes)) {
    return undefined;
  }
  const mimeType = mimeTypeOf(path);
  const text = decodeText(bytes.value);
  return Option.isSome(text) ? { text: text.value, mimeType } : { bytes: bytes.value, mimeType };
});

/** `resources/read` of a `skill://` URI; `None` when it names no served file. */
export const readResource = Effect.fn("McpSkills.readResource")(function* <R>(
  skills: Skills<R>,
  uri: string,
): Effect.fn.Return<Option.Option<ReadonlyArray<McpSchema.ResourceContents>>, Schema.SchemaError, R> {
  const file = yield* readFile(skills, uri);
  if (file === undefined) {
    return Option.none();
  }
  const contents: McpSchema.ResourceContents =
    "text" in file
      ? { uri, mimeType: file.mimeType, text: file.text }
      : { uri, mimeType: file.mimeType, blob: Base64.encode(file.bytes) };
  return Option.some([contents]);
});

/**
 * Serves `skills` on `server`: `skills/list`, `skills/get` and the capability. The extension also registers the
 * `skill://` template with the SDK's resource handlers; `McpServer` replaces those with its own, which serve skill
 * files through `listResources` and `readResource` beside the request's other resources. The source's callbacks run
 * the request's effects with `context`; a failure rejects, which the SDK answers as an internal error.
 */
export const attach = <R>(server: SdkMcpServer, skills: Skills<R>, context: Context.Context<R>): void => {
  const run = <A>(effect: Effect.Effect<A, Schema.SchemaError, R>, ctx: ServerContext): Promise<A> =>
    Effect.runPromiseWith(context)(effect, { signal: ctx.mcpReq.signal });

  const find = (name: string) => Effect.map(skills.list, (all) => all.find((skill) => skill.name === name));

  const source: SkillSource = {
    list: (_params, ctx) =>
      run(
        Effect.map(skills.list, (all) => ({ skills: all.map(toEntry) })),
        ctx,
      ),
    get: (uri, ctx) =>
      run(
        Effect.gen(function* () {
          const parsed = parseUri(uri);
          if (Option.isNone(parsed) || parsed.value.path !== "SKILL.md") {
            return undefined;
          }
          const skill = yield* find(parsed.value.name);
          return skill === undefined ? undefined : toEntry(skill);
        }),
        ctx,
      ),
    read: (uri, ctx) => run(readFile(skills, uri), ctx),
    listResources: (ctx) =>
      run(
        Effect.map(listResources(skills), (all): Array<SdkResource> => [...all]),
        ctx,
      ),
  };

  // Warnings are entries the SDK dropped as invalid; imports check skills with the same rules, so there are none.
  new SkillsExtension({ source, onWarning: () => undefined }).attach(server);
};

/** A `SKILL.md` that serving would reject: bad frontmatter, a name that is not its directory's, or not UTF-8. */
export class SkillInvalid extends Schema.TaggedError<SkillInvalid>()("SkillInvalid", {
  skillName: Schema.String,
  problems: Schema.Array(Schema.String),
}) {
  override get message(): string {
    return this.problems.join("; ");
  }
}

const isCatalogError = (cause: unknown): cause is SkillCatalogError => SkillCatalogError.isInstance(cause);

const decodeFrontmatter = Schema.decodeUnknownEffect(Frontmatter);

/**
 * The frontmatter of the `SKILL.md` of the skill in directory `name`, parsed and checked by the SDK (the Agent Skills
 * rules: `name` matches the directory, `description` is 1 to 1024 characters).
 */
export const parseFrontmatter = Effect.fn("McpSkills.parseFrontmatter")(function* (
  name: string,
  skillMd: Uint8Array,
): Effect.fn.Return<Frontmatter, SkillInvalid> {
  const entry = yield* Effect.tryPromise({
    try: () => skillEntry(name, { "SKILL.md": skillMd }),
    catch: (cause) =>
      new SkillInvalid({
        skillName: name,
        problems: isCatalogError(cause)
          ? cause.problems.map((problem) => problem.message)
          : [cause instanceof Error ? cause.message : "SKILL.md cannot be parsed"],
      }),
  });
  return yield* decodeFrontmatter(entry.frontmatter).pipe(
    Effect.mapError((error) => new SkillInvalid({ skillName: name, problems: [error.message] })),
  );
});
