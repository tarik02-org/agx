/** `hub_import_skills` and `hub_edit_skill`: skill sources from Git, and local skills kept in agx hub. */
import * as Resource from "@agx-hub/domain/Resource";
import * as Skill from "@agx-hub/domain/Skill";
import * as McpError from "@agx-hub/mcp/McpError";
import * as McpServer from "@agx-hub/mcp/McpServer";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as LocalSkills from "./LocalSkills.ts";
import * as ManagementApply from "./ManagementApply.ts";
import * as ManagementInput from "./ManagementInput.ts";
import * as ManagementTool from "./ManagementTool.ts";

const decodeVersionMessage = Schema.decodeEffect(Skill.VersionMessage);
const editSkillArguments = ManagementInput.argumentsOf(ManagementInput.EditSkillParameters);

export const importSkills = (context: ManagementTool.Context): McpServer.Tool<never> =>
  McpServer.tool({
    name: "hub_import_skills",
    title: "Import skills from Git",
    description:
      "Imports the skills of a Git repository (each directory with a SKILL.md) as a skill source, locked to a " +
      "commit and kept up to date by its policy, with a skill resource per skill: its ID is the skill's name, or " +
      "<source id>-<name> when that is taken (suffixed: true). A member's import is their own personal source, an " +
      "owner's or admin's the organization's (theirs with a personal credential_id). " +
      "preview: true lists what it would import and stores nothing. Imported skills are off until enabled, e.g. " +
      "with hub_apply enable target {tag: repo:<owner>/<repo>}.\n" +
      'Example: {"repository_url":"https://github.com/mattpocock/skills","preview":true}',
    annotations: { destructiveHint: false, idempotentHint: false, openWorldHint: true },
    parameters: ManagementInput.ImportParameters,
    handler: (params) =>
      context.audited("hub_import_skills", () =>
        Effect.gen(function* () {
          const { configuration, organizationId, sources, viewer } = context;
          const spec: Skill.SourceSpec = {
            repositoryUrl: params.repository_url,
            subpath: params.subpath ?? "",
            policy: params.policy ?? "branch",
            ref: params.ref ?? "main",
            credentialId: params.credential_id ?? null,
          };
          if (params.preview === true) {
            yield* sources.mayUseCredential(organizationId, viewer, spec.credentialId);
            const preview = yield* sources.preview(organizationId, spec, viewer.userId);
            return yield* ManagementTool.answer({
              commit: preview.commit,
              ref: preview.resolvedRef,
              skills: preview.skills.map((skill): Schema.JsonObject => ({
                name: skill.name,
                description: ManagementInput.short(skill.description),
              })),
              problems: preview.problems.map((problem): Schema.JsonObject => ({
                path: problem.path,
                message: problem.message,
              })),
            });
          }
          const repository = params.repository_url.replace(/\.git$/, "").replace(/\/+$/, "");
          const existing = new Set((yield* sources.list(organizationId)).map((source) => source.id));
          const id =
            params.id ??
            Skill.SkillSourceId.make(
              Resource.uniqueSlug(Resource.slugify(repository.split(/[/:]/).pop() ?? "") || "skills", existing),
            );
          const before = new Set((yield* configuration.listResources(organizationId)).map((resource) => resource.id));
          const source = yield* sources.create(
            organizationId,
            {
              id,
              name: params.name ?? repository.replace(/^[a-z][a-z0-9+.-]*:\/\/[^/]+\//i, ""),
              repositoryUrl: spec.repositoryUrl,
              subpath: spec.subpath,
              policy: spec.policy,
              ref: spec.ref,
              credentialId: spec.credentialId,
              createResources: true,
              // Members add only sources of their own, as in the web app.
              personal: !viewer.manager,
            },
            viewer,
          );
          const created = new Map(
            (yield* configuration.listResources(organizationId)).flatMap((resource) =>
              !before.has(resource.id) &&
              Resource.ResourceSpec.guards.Skill(resource.spec) &&
              resource.spec.sourceId === source.id &&
              resource.spec.skillName !== null
                ? [[resource.spec.skillName, resource.id] as const]
                : [],
            ),
          );
          yield* context.announce;
          const [label] = Resource.autoLabels(
            Resource.ResourceSpec.cases.Skill.make({ sourceId: id, skillName: null, servedName: null }),
            { id, repositoryUrl: params.repository_url },
          );
          return yield* ManagementTool.answer({
            source_id: source.id,
            commit: source.lockedCommit,
            skills: source.skills.map((skill): Schema.JsonObject => ({
              name: skill.name,
              description: ManagementInput.short(skill.description),
              resource_id: created.get(skill.name) ?? null,
              suffixed: (created.get(skill.name) ?? skill.name) !== skill.name,
            })),
            next_step:
              label === undefined
                ? "The skills are off until enabled with hub_apply."
                : `The skills are off until enabled, e.g. hub_apply {"changes":[{"op":"enable","target":{"label":"${label}"}}]}.`,
          });
        }).pipe(ManagementTool.asToolError("hub_import_skills")),
      ),
  });

const saveFiles = Effect.fn("ManagementSkills.saveFiles")(function* (
  context: ManagementTool.Context,
  sourceId: Skill.SkillSourceId,
  skillName: Resource.SkillName,
  edits: ReadonlyArray<typeof ManagementInput.FileEdit.Type>,
  message: string,
  baseCommit: Skill.CommitSha | undefined,
) {
  const contents = yield* context.sources.contents(context.organizationId, sourceId, skillName, Option.none());
  const deleted = new Set(edits.flatMap((edit) => (edit.delete === true ? [edit.path] : [])));
  const written = new Map(
    edits.flatMap((edit) => (edit.text === undefined || edit.delete === true ? [] : [[edit.path, edit.text] as const])),
  );
  const kept = contents.files.flatMap((file): ReadonlyArray<Skill.DraftFile> =>
    deleted.has(file.path) || written.has(file.path)
      ? []
      : [
          {
            path: file.path,
            executable: file.executable,
            content: Skill.FileContent.cases.Stored.make({ hash: file.hash }),
          },
        ],
  );
  const changed = [...written].map(([path, text]): Skill.DraftFile => ({
    path,
    executable: contents.files.find((file) => file.path === path)?.executable ?? false,
    content: Skill.FileContent.cases.Text.make({ text }),
  }));
  const checkedMessage = yield* decodeVersionMessage(message);
  return yield* context.local.save(context.organizationId, context.author, sourceId, skillName, {
    baseCommit: baseCommit ?? contents.version.commit,
    message: checkedMessage,
    files: [...kept, ...changed],
  });
});

export const editSkill = (context: ManagementTool.Context): McpServer.Tool<never> =>
  McpServer.tool({
    name: "hub_edit_skill",
    title: "Create or edit a local skill",
    description:
      "Creates, edits or deletes a skill of a local skill source (one kept in agx hub). Each save is a new version " +
      "with a message, checked like an import; history and rollback are in the web app. Members write only their own " +
      "personal sources, and a source created for a member is theirs. " +
      "files lists only what changes: {path, text} writes a file, {path, delete: true} removes one, the rest stay. " +
      "create also makes the source when source_name is given, and a skill resource on for you. delete asks the " +
      "user first.\n" +
      'Example: {"source_id":"team","skill":"release-notes","action":"create","source_name":"Team skills",' +
      '"description":"Write release notes from merged PRs. Use when preparing a release."}\n' +
      'Example: {"source_id":"team","skill":"release-notes","message":"Add a template",' +
      String.raw`"files":[{"path":"references/template.md","text":"# Release notes\n…"}]}`,
    annotations: { destructiveHint: false, idempotentHint: false },
    parameters: ManagementInput.EditSkillParameters,
    handler: (params, call) =>
      context.audited("hub_edit_skill", (finish) =>
        Effect.gen(function* () {
          const { author, configuration, local, member, organizationId, sources, viewer } = context;
          const action = params.action ?? "save";
          const exists = (yield* sources.list(organizationId)).some((source) => source.id === params.source_id);
          if (exists || action !== "create") {
            yield* sources.access(organizationId, params.source_id, viewer, true);
          }
          if (action === "delete") {
            const args = yield* editSkillArguments(params);
            const asked = yield* context.approve(
              "hub_edit_skill",
              args,
              call,
              [`delete skill ${params.source_id}/${params.skill}`],
              finish,
            );
            if (Option.isSome(asked)) {
              return asked.value;
            }
            return yield* context.execute(
              "hub_edit_skill",
              Effect.gen(function* () {
                yield* local.remove(organizationId, author, params.source_id, params.skill);
                yield* context.announce;
                return yield* ManagementTool.answer({
                  source_id: params.source_id,
                  skill: params.skill,
                  deleted: true,
                });
              }).pipe(ManagementTool.asToolError("hub_edit_skill")),
            );
          }
          // Creating the source, the skill, its resource and its rule, and writing files, commit as one.
          return yield* context.execute(
            "hub_edit_skill",
            Effect.gen(function* () {
              const resourceId = yield* context.transactions.run(
                Effect.gen(function* () {
                  let resourceId: string | null = null;
                  if (action === "create") {
                    if (params.description === undefined) {
                      return yield* McpError.toolError(
                        "hub_edit_skill",
                        "create needs description: what the skill is for and when to use it",
                      );
                    }
                    if (!exists) {
                      if (params.source_name === undefined) {
                        return yield* McpError.toolError(
                          "hub_edit_skill",
                          `There is no source ${params.source_id}; pass source_name to create it as a local source`,
                        );
                      }
                      yield* local.createSource(
                        organizationId,
                        { id: params.source_id, name: params.source_name, personal: !viewer.manager },
                        member.userId,
                      );
                    }
                    const skillMd = yield* LocalSkills.templateOf(params.skill, params.description);
                    yield* local.createSkill(
                      organizationId,
                      author,
                      {
                        target: Skill.LocalTarget.cases.Existing.make({ sourceId: params.source_id }),
                        name: params.skill,
                        message: `Create ${params.skill}`,
                        files: [
                          {
                            path: "SKILL.md",
                            executable: false,
                            content: Skill.FileContent.cases.Text.make({ text: skillMd }),
                          },
                        ],
                      },
                      { creator: null },
                    );
                    const taken = new Set(
                      (yield* configuration.listResources(organizationId)).map((resource) => resource.id),
                    );
                    const created = yield* configuration.createResourceAs(member, {
                      id: Resource.skillResourceId(params.source_id, params.skill, taken),
                      name: params.skill,
                      description: params.description,
                      spec: Resource.ResourceSpec.cases.Skill.make({
                        sourceId: params.source_id,
                        skillName: params.skill,
                        servedName: params.skill,
                      }),
                      personal: true,
                    });
                    yield* ManagementApply.enableResource(context, created.id, "me");
                    resourceId = created.id;
                  }
                  const edits = params.files ?? [];
                  if (edits.length > 0) {
                    if (params.message === undefined && action === "save") {
                      return yield* McpError.toolError("hub_edit_skill", "Saving needs message: what changed");
                    }
                    yield* saveFiles(
                      context,
                      params.source_id,
                      params.skill,
                      edits,
                      params.message ?? `Write ${params.skill}`,
                      params.base_commit,
                    );
                  } else if (action === "save") {
                    return yield* McpError.toolError("hub_edit_skill", "Saving needs files: the files that change");
                  }
                  return resourceId;
                }),
              );
              const detail = yield* sources.skill(organizationId, params.source_id, params.skill, Option.none());
              yield* context.announce;
              return yield* ManagementTool.answer({
                source_id: params.source_id,
                skill: params.skill,
                commit: detail.version.commit,
                files: detail.files.map((file) => file.path),
                resource_id: resourceId,
              });
            }).pipe(ManagementTool.asToolError("hub_edit_skill")),
          );
        }).pipe(ManagementTool.asToolError("hub_edit_skill")),
      ),
  });
