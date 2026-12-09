import * as Bundle from "@agx-hub/domain/Bundle";
import * as Client from "@agx-hub/domain/Client";
import * as Resource from "@agx-hub/domain/Resource";
import * as Rule from "@agx-hub/domain/Rule";
import type * as Session from "@agx-hub/domain/Session";
import type * as Skill from "@agx-hub/domain/Skill";
import { makeMcpClient } from "@agx-hub/mcp/McpClientLive";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpServer from "effect/http/HttpServer";
import * as Configuration from "../src/Configuration.ts";
import * as LocalSkills from "../src/LocalSkills.ts";
import * as Organizations from "../src/Organizations.ts";
import * as SkillSources from "../src/SkillSources.ts";
import * as SkillTree from "../src/SkillTree.ts";
import * as TestGit from "./TestGit.ts";
import * as TestServer from "./TestServer.ts";

// SAFETY: test fixtures, valid slugs.
const sid = (id: string) => id as Skill.SkillSourceId;
// SAFETY: the organization rows are inserted with these IDs.
const org = (id: string) => id as Session.OrganizationId;

// SAFETY: a test fixture; an organization's source records no owner, so the ID only has to be a string.
const manager: SkillSources.Viewer = { userId: "test-manager" as Session.UserId, manager: true };

const seedOrganization = (id: string) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`
      INSERT INTO organizations (id, name, slug, created_at) VALUES (${id}, ${id}, ${id}, now()) ON CONFLICT DO NOTHING
    `;
    return org(id);
  });

const create = (
  url: string,
  id: string,
  overrides: Partial<Skill.CreateSkillSource> = {},
): Skill.CreateSkillSource => ({
  id: sid(id),
  name: id,
  repositoryUrl: url,
  subpath: "",
  policy: "branch",
  ref: "main",
  credentialId: null,
  createResources: false,
  ...overrides,
});

const blobCount = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const rows = yield* sql<{ count: string }>`SELECT count(*)::text AS count FROM blobs`;
  return Number(rows[0]?.count);
});

const executables = ["skills/alpha/scripts/run.sh"];

const baseTree: TestGit.Tree = {
  "README.md": "# not a skill\n",
  "skills/alpha/SKILL.md": TestGit.skillMd("alpha", "Does alpha things"),
  "skills/alpha/references/guide.md": "Read me.\n",
  "skills/alpha/scripts/run.sh": "#!/bin/sh\necho alpha\n",
  "skills/alpha/.hidden": "secret\n",
  "skills/beta/SKILL.md": TestGit.skillMd("beta", "Does beta things"),
  "skills/broken/SKILL.md": TestGit.skillMd("not-broken", "Name does not match its directory"),
};

describe("SkillTree", () => {
  const refs = [
    { commit: "a".repeat(40), name: "refs/heads/main" },
    { commit: "1".repeat(40), name: "refs/tags/v1.0.0" },
    { commit: "2".repeat(40), name: "refs/tags/v1.2.0" },
    { commit: "3".repeat(40), name: "refs/tags/v1.4.0" },
    { commit: "4".repeat(40), name: "refs/tags/v1.4.0^{}" },
    { commit: "5".repeat(40), name: "refs/tags/v2.0.0" },
    { commit: "6".repeat(40), name: "refs/tags/v1.5.0-rc.1" },
    { commit: "7".repeat(40), name: "refs/tags/latest" },
  ];

  it("follows the highest tag a semver range matches, peeling annotated tags", () => {
    expect(SkillTree.resolveSemver("^1", refs)).toEqual(
      Result.succeed({ commit: "4".repeat(40), resolvedRef: "refs/tags/v1.4.0" }),
    );
    expect(SkillTree.resolveSemver("~1.2", refs)).toEqual(
      Result.succeed({ commit: "2".repeat(40), resolvedRef: "refs/tags/v1.2.0" }),
    );
    expect(SkillTree.resolveSemver(">=2", refs)).toEqual(
      Result.succeed({ commit: "5".repeat(40), resolvedRef: "refs/tags/v2.0.0" }),
    );
    expect(Result.isFailure(SkillTree.resolveSemver("^3", refs))).toBe(true);
    expect(Result.isFailure(SkillTree.resolveSemver("not a range", refs))).toBe(true);
  });

  it("resolves branches, pinned commits and pinned tags", () => {
    expect(SkillTree.resolveTarget("branch", "main", refs)).toEqual(
      Result.succeed({ commit: "a".repeat(40), resolvedRef: "refs/heads/main" }),
    );
    expect(SkillTree.resolveTarget("pinned", "b".repeat(40), [])).toEqual(
      Result.succeed({ commit: "b".repeat(40), resolvedRef: "b".repeat(40) }),
    );
    expect(SkillTree.resolveTarget("pinned", "v1.4.0", refs)).toEqual(
      Result.succeed({ commit: "4".repeat(40), resolvedRef: "refs/tags/v1.4.0" }),
    );
    expect(Result.isFailure(SkillTree.resolveTarget("branch", "dev", refs))).toBe(true);
    expect(SkillTree.remotePatterns("pinned", "c".repeat(40))).toEqual(Option.none());
  });

  it("discovers skills, gives each file to the deepest skill and refuses symlinks and oversized skills", () => {
    const discovery = SkillTree.discover(
      [
        { mode: "100644", size: 1, path: "skills/a/SKILL.md" },
        { mode: "100644", size: 1, path: "skills/a/notes.md" },
        { mode: "100644", size: 1, path: "skills/a/inner/SKILL.md" },
        { mode: "100755", size: 1, path: "skills/a/inner/run.sh" },
        { mode: "100644", size: 1, path: "skills/link/SKILL.md" },
        { mode: "120000", size: 1, path: "skills/link/escape" },
        { mode: "100644", size: 1, path: "skills/big/SKILL.md" },
        { mode: "100644", size: SkillTree.limits.bytes, path: "skills/big/data.bin" },
        { mode: "100644", size: 1, path: "other/b/SKILL.md" },
      ],
      "skills",
      "repo",
    );
    expect(discovery.skills.map((skill) => [skill.name, skill.files.map((file) => file.path)])).toEqual([
      ["a", ["SKILL.md", "notes.md"]],
      ["inner", ["SKILL.md", "run.sh"]],
    ]);
    expect(discovery.skills[1]?.files[1]?.executable).toBe(true);
    expect(discovery.problems).toEqual([
      { path: "skills/big", message: "More than 16 MiB; skill big skipped" },
      { path: "skills/link/escape", message: "Symlinks are not supported; skill link skipped" },
    ]);
    expect(SkillTree.discover([{ mode: "100644", size: 1, path: "SKILL.md" }], "", "my-skill").skills[0]?.name).toBe(
      "my-skill",
    );
    expect(SkillTree.repositoryName("https://github.com/mattpocock/skills.git")).toBe("skills");
  });

  it.effect("encodes equal trees as byte-equal manifests, whatever the file order", () =>
    Effect.gen(function* () {
      const files = [
        { path: "b.md", hash: "2".repeat(64), size: 2, executable: false },
        { path: "SKILL.md", hash: "1".repeat(64), size: 1, executable: false },
        { path: "a/run.sh", hash: "3".repeat(64), size: 3, executable: true },
      ];
      const encode = Schema.encodeEffect(SkillTree.ManifestJson);
      const forward = yield* encode(SkillTree.manifestOf(files));
      expect(yield* encode(SkillTree.manifestOf(files.toReversed()))).toBe(forward);
      expect(forward).toBe(
        `{"version":1,"files":[` +
          `{"path":"SKILL.md","hash":"${"1".repeat(64)}","size":1,"executable":false},` +
          `{"path":"a/run.sh","hash":"${"3".repeat(64)}","size":3,"executable":true},` +
          `{"path":"b.md","hash":"${"2".repeat(64)}","size":2,"executable":false}]}`,
      );
    }),
  );
});

describe("SkillSources", () => {
  it.layer(TestServer.layerServices)((it) => {
    it.effect("previews and imports the skills of a local repository", () =>
      Effect.gen(function* () {
        const sources = yield* SkillSources.SkillSources;
        const repo = yield* TestGit.make();
        const commit = yield* repo.commit(baseTree, executables);
        const orgId = yield* seedOrganization("org-import");

        const preview = yield* sources.preview(orgId, create(repo.url, "x"));
        expect(preview.commit).toBe(commit);
        expect(preview.resolvedRef).toBe("refs/heads/main");
        expect(preview.skills.map((skill) => [skill.name, skill.path, skill.files])).toEqual([
          ["alpha", "skills/alpha", 3],
          ["beta", "skills/beta", 1],
        ]);
        expect(preview.problems).toHaveLength(1);
        expect(preview.problems[0]?.path).toBe("skills/broken/SKILL.md");

        const source = yield* sources.create(orgId, create(repo.url, "team-skills", { subpath: "skills" }), manager);
        expect(source.lockedCommit).toBe(commit);
        expect(source.latestCommit).toBe(commit);
        expect(source.lockedRef).toBe("refs/heads/main");
        expect(source.skills.map((skill) => skill.name)).toEqual(["alpha", "beta"]);

        const alpha = yield* sources.skill(orgId, source.id, "alpha", Option.none());
        expect(alpha.frontmatter).toEqual({ name: "alpha", description: "Does alpha things" });
        expect(alpha.skillMd).toContain("# alpha");
        expect(alpha.files.map((file) => [file.path, file.executable])).toEqual([
          ["SKILL.md", false],
          ["references/guide.md", false],
          ["scripts/run.sh", true],
        ]);
        const contents = yield* sources.contents(orgId, source.id, "alpha", Option.none());
        expect(contents.files.find((file) => file.path === "references/guide.md")?.text).toBe("Read me.\n");

        const taken = yield* sources.create(orgId, create(repo.url, "team-skills"), manager).pipe(Effect.flip);
        expect(taken._tag).toBe("SkillSourceIdTaken");
        const empty = yield* sources
          .create(orgId, create(repo.url, "nothing", { subpath: "docs" }), manager)
          .pipe(Effect.flip);
        expect(empty._tag).toBe("SkillImportFailed");
        const noBranch = yield* sources.preview(orgId, create(repo.url, "x", { ref: "dev" })).pipe(Effect.flip);
        expect(noBranch.message).toContain("No branch dev");
      }).pipe(Effect.scoped),
    );

    it.effect("stores each distinct file once and gives equal trees the same manifest hash", () =>
      Effect.gen(function* () {
        const sources = yield* SkillSources.SkillSources;
        const repo = yield* TestGit.make();
        yield* repo.commit({
          "one/SKILL.md": TestGit.skillMd("one", "First"),
          "one/shared.md": "same bytes\n",
          "two/SKILL.md": TestGit.skillMd("two", "Second"),
          "two/shared.md": "same bytes\n",
        });
        const orgId = yield* seedOrganization("org-dedupe");

        const before = yield* blobCount;
        const first = yield* sources.create(orgId, create(repo.url, "first"), manager);
        // two SKILL.md, one shared file, two manifests
        expect((yield* blobCount) - before).toBe(5);
        const second = yield* sources.create(orgId, create(repo.url, "second"), manager);
        expect((yield* blobCount) - before).toBe(5);
        expect(second.skills.map((skill) => skill.manifestHash)).toEqual(
          first.skills.map((skill) => skill.manifestHash),
        );
      }).pipe(Effect.scoped),
    );

    it.effect("imports new commits of a tracked branch, keeps history and rolls back", () =>
      Effect.gen(function* () {
        const sources = yield* SkillSources.SkillSources;
        const repo = yield* TestGit.make();
        const first = yield* repo.commit(baseTree, executables);
        const orgId = yield* seedOrganization("org-update");
        const source = yield* sources.create(orgId, create(repo.url, "tracked"), manager);

        // nothing moved: the check changes nothing
        expect((yield* sources.check(orgId, source.id)).lockedCommit).toBe(first);
        expect((yield* sources.get(orgId, source.id)).imports).toHaveLength(1);

        const second = yield* repo.commit({
          ...baseTree,
          "skills/beta/SKILL.md": TestGit.skillMd("beta", "Does beta things, better"),
          "skills/gamma/SKILL.md": TestGit.skillMd("gamma", "New"),
        });
        yield* sources.checkAll;
        const updated = yield* sources.get(orgId, source.id);
        expect(updated.source.lockedCommit).toBe(second);
        expect(updated.source.skills.map((skill) => skill.name)).toEqual(["alpha", "beta", "gamma"]);
        expect(updated.imports.map((entry) => entry.commit).toSorted()).toEqual([first, second].toSorted());
        expect(updated.source.skills.find((skill) => skill.name === "beta")?.description).toBe(
          "Does beta things, better",
        );

        const rolledBack = yield* sources.rollback(orgId, source.id, first);
        expect(rolledBack.lockedCommit).toBe(first);
        expect(rolledBack.latestCommit).toBe(second);
        expect(rolledBack.skills.map((skill) => skill.name)).toEqual(["alpha", "beta"]);
        // the rollback holds while the branch stays where it was
        expect((yield* sources.check(orgId, source.id)).lockedCommit).toBe(first);

        const unknown = yield* sources.rollback(orgId, source.id, "f".repeat(40)).pipe(Effect.flip);
        expect(unknown._tag).toBe("SkillVersionNotFound");

        // the branch moves on: the source follows it again
        const third = yield* repo.commit({ ...baseTree, "skills/delta/SKILL.md": TestGit.skillMd("delta", "Later") });
        expect((yield* sources.check(orgId, source.id)).lockedCommit).toBe(third);

        // a commit without skills is not imported; the error is recorded and the lock stays
        yield* repo.commit({ "README.md": "nothing here\n" });
        const failed = yield* sources.check(orgId, source.id).pipe(Effect.flip);
        expect(failed._tag).toBe("SkillImportFailed");
        const after = yield* sources.get(orgId, source.id);
        expect(after.source.lockedCommit).toBe(third);
        expect(after.source.lastCheckError).toContain("No skills");
      }).pipe(Effect.scoped),
    );

    it.effect("follows semver tags and leaves pinned sources alone", () =>
      Effect.gen(function* () {
        const sources = yield* SkillSources.SkillSources;
        const repo = yield* TestGit.make();
        const orgId = yield* seedOrganization("org-semver");
        const v1 = yield* repo.commit({ "s/SKILL.md": TestGit.skillMd("s", "v1") });
        yield* repo.tag("v1.0.0", "first release");
        const semver = yield* sources.create(
          orgId,
          create(repo.url, "semver", { policy: "semver", ref: "^1" }),
          manager,
        );
        const pinned = yield* sources.create(
          orgId,
          create(repo.url, "pinned", { policy: "pinned", ref: "v1.0.0" }),
          manager,
        );
        expect(semver.lockedCommit).toBe(v1);
        expect(semver.lockedRef).toBe("refs/tags/v1.0.0");
        expect(pinned.lockedCommit).toBe(v1);

        const v11 = yield* repo.commit({ "s/SKILL.md": TestGit.skillMd("s", "v1.1") });
        yield* repo.tag("v1.1.0");
        yield* repo.commit({ "s/SKILL.md": TestGit.skillMd("s", "v2") });
        yield* repo.tag("v2.0.0");
        yield* sources.checkAll;
        expect((yield* sources.get(orgId, semver.id)).source.lockedCommit).toBe(v11);
        expect((yield* sources.check(orgId, pinned.id)).lockedCommit).toBe(v1);
      }).pipe(Effect.scoped),
    );

    it.effect("edits a source: renames it, imports a new subpath or ref at once, and keeps it on a failed import", () =>
      Effect.gen(function* () {
        const sources = yield* SkillSources.SkillSources;
        const repo = yield* TestGit.make();
        const orgId = yield* seedOrganization("org-edit");
        const first = yield* repo.commit({
          "a/one/SKILL.md": TestGit.skillMd("one", "One"),
          "b/two/SKILL.md": TestGit.skillMd("two", "Two"),
        });
        yield* repo.tag("v1.0.0");
        const second = yield* repo.commit({
          "a/one/SKILL.md": TestGit.skillMd("one", "One, later"),
          "b/two/SKILL.md": TestGit.skillMd("two", "Two"),
        });
        const source = yield* sources.create(orgId, create(repo.url, "edited", { subpath: "a" }), manager);
        expect(source.skills.map((skill) => skill.name)).toEqual(["one"]);

        const renamed = yield* sources.update(orgId, source.id, { name: "Renamed" });
        expect(renamed.name).toBe("Renamed");
        expect(renamed.lockedCommit).toBe(second);

        // the same commit under another subpath is imported again
        const moved = yield* sources.update(orgId, source.id, { subpath: "b" });
        expect(moved.git?.subpath).toBe("b");
        expect(moved.lockedCommit).toBe(second);
        expect(moved.skills.map((skill) => skill.name)).toEqual(["two"]);
        expect((yield* sources.get(orgId, source.id)).imports).toHaveLength(1);

        const empty = yield* sources.update(orgId, source.id, { subpath: "c" }).pipe(Effect.flip);
        expect(empty._tag).toBe("SkillImportFailed");
        const kept = yield* sources.get(orgId, source.id);
        expect(kept.source.git?.subpath).toBe("b");
        expect(kept.source.skills.map((skill) => skill.name)).toEqual(["two"]);

        // pinning to a tag moves the lock there, even backwards
        const pinned = yield* sources.update(orgId, source.id, { subpath: "a", policy: "pinned", ref: "v1.0.0" });
        expect(pinned.lockedCommit).toBe(first);
        expect(pinned.skills.find((skill) => skill.name === "one")?.description).toBe("One");

        const local = yield* LocalSkills.LocalSkills.pipe(
          Effect.flatMap((skills) => skills.createSource(orgId, { id: sid("local"), name: "local" })),
        );
        expect((yield* sources.update(orgId, local.id, { ref: "dev" }).pipe(Effect.flip))._tag).toBe(
          "SkillSourceNotGit",
        );
        expect((yield* sources.update(orgId, local.id, { name: "Local" })).name).toBe("Local");
      }).pipe(Effect.scoped),
    );
  });
});

const baseUrl = HttpServer.addressFormattedWith((address) => Effect.succeed(address.replace("0.0.0.0", "127.0.0.1")));

describe("/mcp skills", () => {
  it.layer(TestServer.layer)((it) => {
    it.effect("serves the selected skills through the Skills extension, tools and instructions", () =>
      Effect.gen(function* () {
        const sources = yield* SkillSources.SkillSources;
        const configuration = yield* Configuration.Configuration;
        const organizations = yield* Organizations.Organizations;
        const repo = yield* TestGit.make();
        yield* repo.commit(baseTree, executables);
        const erin = yield* TestServer.seedUser("erin", {
          organization: { id: "org-mcp-skills", name: "Skills", role: "owner" },
        });
        const membership = yield* organizations.membership(erin).pipe(Effect.flatMap(Effect.fromOption), Effect.orDie);
        yield* sources.create(membership.id, create(repo.url, "team", { createResources: true }), manager);
        const resources = yield* configuration.listResources(membership.id);
        expect(resources.map((resource) => [resource.id, resource.spec])).toEqual([
          [
            "alpha",
            Resource.ResourceSpec.cases.Skill.make({ sourceId: "team", skillName: "alpha", servedName: "alpha" }),
          ],
          ["beta", Resource.ResourceSpec.cases.Skill.make({ sourceId: "team", skillName: "beta", servedName: "beta" })],
        ]);
        // Another source with the same skills still gets a resource per skill, under the source-suffixed ID.
        yield* sources.create(membership.id, create(repo.url, "vendor", { createResources: true }), manager);
        expect(
          (yield* configuration.listResources(membership.id))
            .filter((resource) => resource.id.startsWith("vendor-"))
            .map((resource) => [resource.id, resource.spec]),
        ).toEqual([
          [
            "vendor-alpha",
            Resource.ResourceSpec.cases.Skill.make({ sourceId: "vendor", skillName: "alpha", servedName: "alpha" }),
          ],
          [
            "vendor-beta",
            Resource.ResourceSpec.cases.Skill.make({ sourceId: "vendor", skillName: "beta", servedName: "beta" }),
          ],
        ]);
        // only alpha is selected
        yield* configuration.createRule(membership, erin, {
          owner: Rule.Owner.cases.Org.make({}),
          action: "add",
          // SAFETY: created above from the skill's name.
          targets: [Bundle.Item.cases.Resource.make({ resourceId: "alpha" as Resource.ResourceId })],
          mode: "default",
        });
        const created = yield* TestServer.createToken(
          erin,
          {
            name: "agent",
            client: Client.ClientChoice.cases.New.make({ name: "erin-laptop" }),
          },
          membership.id,
        );

        const url = yield* baseUrl;
        const client = yield* makeMcpClient({
          url: `${url}/mcp`,
          headers: { authorization: `Bearer ${created.secret}` },
        }).pipe(Effect.provide(FetchHttpClient.layer));

        expect(client.supportsSkills).toBe(true);
        expect(client.instructions).toContain("## Skills");
        expect(client.instructions).toContain("agx hub serves the skills alpha.");
        const getSkill = (yield* client.listTools).find((tool) => tool.name === "hub_get_skill");
        expect(getSkill?.description).toContain("- alpha: Does alpha things");
        expect(getSkill?.description).not.toContain("beta");
        expect(client.instructions).not.toContain("beta");

        const listed = yield* client.listSkills;
        expect(listed.map((skill) => skill.uri)).toEqual(["skill://alpha/SKILL.md"]);
        expect(listed[0]?.frontmatter).toEqual({ name: "alpha", description: "Does alpha things" });
        expect(listed[0]?.resources).toHaveLength(3);

        const skillMd = yield* client.readSkill("skill://alpha/SKILL.md");
        expect(skillMd.verified).toBe(true);
        expect(skillMd.text).toContain("# alpha");
        const guide = yield* client.readSkill("skill://alpha/SKILL.md", "references/guide.md");
        expect(guide).toMatchObject({ verified: true, text: "Read me.\n" });

        const index = yield* client.readResource("skill://index.json");
        expect(index[0]?.text).toBe(
          '{"skills":[{"name":"alpha","type":"skill-md","description":"Does alpha things","url":"skill://alpha/SKILL.md"}]}',
        );
        const unselected = yield* client.readResource("skill://beta/SKILL.md").pipe(Effect.flip);
        expect(unselected._tag).toBe("McpProtocolError");

        const tools = (yield* client.listTools).map((tool) => tool.name);
        expect(tools).toEqual(expect.arrayContaining(["hub_list_skills", "hub_get_skill", "hub_get_skill_file"]));
        const overview = yield* client.callTool("hub_get_skill", { name: "alpha" });
        expect(overview.structuredContent).toMatchObject({
          name: "alpha",
          files: [{ path: "SKILL.md" }, { path: "references/guide.md", size: 9 }, { path: "scripts/run.sh" }],
        });
        const script = yield* client.callTool("hub_get_skill_file", { name: "alpha", path: "scripts/run.sh" });
        expect(script.content[0]).toEqual({ type: "text", text: "#!/bin/sh\necho alpha\n" });
        const absent = yield* client.callTool("hub_get_skill", { name: "beta" }).pipe(Effect.flip);
        expect(absent.message).toContain("No skill named beta");
      }).pipe(Effect.scoped),
    );
  });
});
