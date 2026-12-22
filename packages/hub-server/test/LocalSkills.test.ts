import * as Bundle from "@agx-hub/domain/Bundle";
import * as Client from "@agx-hub/domain/Client";
import * as Rule from "@agx-hub/domain/Rule";
import * as Skill from "@agx-hub/domain/Skill";
import type * as Resource from "@agx-hub/domain/Resource";
import type * as Session from "@agx-hub/domain/Session";
import * as McpClient from "@agx-hub/mcp/McpClient";
import { describe, expect, it } from "@effect/vitest";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Queue from "effect/Queue";
import * as SqlClient from "effect/sql/SqlClient";
import * as TestClock from "effect/testing/TestClock";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpServer from "effect/http/HttpServer";
import * as Configuration from "../src/Configuration.ts";
import * as LocalSkills from "../src/LocalSkills.ts";
import * as Organizations from "../src/Organizations.ts";
import * as SkillSources from "../src/SkillSources.ts";
import * as TestGit from "./TestGit.ts";
import * as TestServer from "./TestServer.ts";

// SAFETY: test fixtures, valid slugs.
const sid = (id: string) => id as Skill.SkillSourceId;
// SAFETY: the organization rows are inserted with these IDs.
const org = (id: string) => id as Session.OrganizationId;

// SAFETY: a test fixture; an organization's source records no owner, so the ID only has to be a string.
const manager: SkillSources.Viewer = { userId: "test-manager" as Session.UserId, manager: true };

const author: Skill.VersionAuthor = { id: "u-olivia", name: "Olivia" };

/** A skill from the `SKILL.md` template in an existing local source, as the management tools make one. */
const templated = (
  organizationId: Session.OrganizationId,
  by: Skill.VersionAuthor,
  sourceId: Skill.SkillSourceId,
  request: { readonly name: string; readonly description: string },
) =>
  Effect.gen(function* () {
    const local = yield* LocalSkills.LocalSkills;
    const sources = yield* SkillSources.SkillSources;
    const skillMd = yield* LocalSkills.templateOf(request.name, request.description);
    yield* local.createSkill(
      organizationId,
      by,
      {
        target: Skill.LocalTarget.cases.Existing.make({ sourceId }),
        name: request.name,
        message: `Create ${request.name}`,
        files: [{ path: "SKILL.md", executable: false, content: Skill.FileContent.cases.Text.make({ text: skillMd }) }],
      },
      { creator: null },
    );
    return { skill: yield* sources.skill(organizationId, sourceId, request.name, Option.none()) };
  });

const seedOrganization = (id: string) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`
      INSERT INTO organizations (id, name, slug, created_at) VALUES (${id}, ${id}, ${id}, now()) ON CONFLICT DO NOTHING
    `;
    return org(id);
  });

const gitSource = (url: string, id: string, createResources = false): Skill.CreateSkillSource => ({
  id: sid(id),
  name: id,
  repositoryUrl: url,
  subpath: "",
  policy: "branch",
  ref: "main",
  credentialId: null,
  createResources,
});

const text = (path: string, content: string, executable = false): Skill.DraftFile => ({
  path,
  executable,
  content: Skill.FileContent.cases.Text.make({ text: content }),
});

/** The text of every file of a version, by path. */
const textsOf = (contents: Skill.SkillContents) =>
  Object.fromEntries(contents.files.map((file) => [file.path, file.text]));

/** Skill alpha of a repository, with its guide. */
const alpha = (guide: string) => ({
  "alpha/SKILL.md": TestGit.skillMd("alpha", "Does alpha things"),
  "alpha/guide.md": guide,
});

describe("LocalSkills", () => {
  it.layer(TestServer.layerServices)((it) => {
    it.effect("creates local sources and skills from the template, and refuses what does not fit", () =>
      Effect.gen(function* () {
        const local = yield* LocalSkills.LocalSkills;
        const sources = yield* SkillSources.SkillSources;
        const orgId = yield* seedOrganization("org-local");

        const source = yield* local.createSource(orgId, { id: sid("mine"), name: "Mine" });
        expect(source).toMatchObject({ kind: "local", git: null, lockedCommit: null, skills: [] });
        const taken = yield* local.createSource(orgId, { id: sid("mine"), name: "Again" }).pipe(Effect.flip);
        expect(taken._tag).toBe("SkillSourceIdTaken");

        const { skill: created } = yield* templated(orgId, author, source.id, {
          name: "notes",
          description: "Takes notes: short ones",
        });
        expect(created.frontmatter).toEqual({ name: "notes", description: "Takes notes: short ones" });
        expect(created.skillMd).toContain("# notes");
        expect(created.files.map((file) => file.path)).toEqual(["SKILL.md"]);
        const listed = yield* sources.list(orgId);
        expect(listed[0]?.skills.map((skill) => skill.name)).toEqual(["notes"]);
        expect(listed[0]?.lockedCommit).toBe(created.version.commit);

        const again = yield* templated(orgId, author, source.id, { name: "notes", description: "x" }).pipe(Effect.flip);
        expect(again._tag).toBe("SkillExists");
        const check = yield* sources.check(orgId, source.id).pipe(Effect.flip);
        expect(check._tag).toBe("SkillSourceNotGit");

        const detail = yield* sources.get(orgId, source.id);
        expect(detail.imports[0]).toMatchObject({ author, message: "Create notes", resolvedRef: "local" });

        yield* local.remove(orgId, author, source.id, "notes");
        expect((yield* sources.get(orgId, source.id)).source.skills).toEqual([]);
        const gone = yield* local.remove(orgId, author, source.id, "notes").pipe(Effect.flip);
        expect(gone._tag).toBe("SkillVersionNotFound");
      }),
    );

    it.effect("saves versions with their author and message, keeps history and rolls back as a new version", () =>
      Effect.gen(function* () {
        const local = yield* LocalSkills.LocalSkills;
        const sources = yield* SkillSources.SkillSources;
        const orgId = yield* seedOrganization("org-versions");
        yield* local.createSource(orgId, { id: sid("edits"), name: "Edits" });
        const { skill: first } = yield* templated(orgId, author, sid("edits"), {
          name: "tidy",
          description: "Tidies",
        });

        const skillMd = TestGit.skillMd("tidy", "Tidies up, better");
        const second = yield* local.save(orgId, author, sid("edits"), "tidy", {
          baseCommit: first.version.commit,
          message: "Explain it better",
          files: [text("SKILL.md", skillMd), text("scripts/run.sh", "#!/bin/sh\n", true)],
        });
        expect(second.version.description).toBe("Tidies up, better");
        expect(second.files.map((file) => [file.path, file.executable])).toEqual([
          ["SKILL.md", false],
          ["scripts/run.sh", true],
        ]);

        // a file kept by its hash needs no new bytes
        const kept = second.files.find((file) => file.path === "scripts/run.sh");
        const third = yield* local.save(orgId, author, sid("edits"), "tidy", {
          baseCommit: second.version.commit,
          message: "Retitle",
          files: [
            text("SKILL.md", skillMd.replace("# tidy", "# Tidy")),
            {
              path: "scripts/run.sh",
              executable: true,
              content: Skill.FileContent.cases.Stored.make({ hash: kept?.hash ?? "" }),
            },
          ],
        });
        expect(third.version.commit).not.toBe(second.version.commit);

        // an edit started from an older version is refused
        const stale = yield* local
          .save(orgId, author, sid("edits"), "tidy", {
            baseCommit: second.version.commit,
            message: "Late",
            files: [text("SKILL.md", skillMd)],
          })
          .pipe(Effect.flip);
        expect(stale._tag).toBe("SkillEditConflict");

        const history = yield* sources.history(orgId, sid("edits"), "tidy");
        expect(history.entries.map((entry) => [entry.message, entry.author?.name, entry.locked])).toEqual([
          ["Retitle", "Olivia", true],
          ["Explain it better", "Olivia", false],
          ["Create tidy", "Olivia", false],
        ]);

        const restored = yield* local.restore(orgId, author, sid("edits"), "tidy", { commit: first.version.commit });
        expect(restored.version.manifestHash).toBe(first.version.manifestHash);
        expect(restored.version.commit).not.toBe(first.version.commit);
        const after = yield* sources.history(orgId, sid("edits"), "tidy");
        expect(after.entries).toHaveLength(4);
        expect(after.entries[0]).toMatchObject({
          locked: true,
          message: `Roll back tidy to ${first.version.commit.slice(0, 12)}`,
        });
        expect(textsOf(yield* sources.contents(orgId, sid("edits"), "tidy", Option.none()))).toEqual(
          textsOf(yield* sources.contents(orgId, sid("edits"), "tidy", Option.some(first.version.commit))),
        );
      }),
    );

    it.effect("saves a version without a message", () =>
      Effect.gen(function* () {
        const local = yield* LocalSkills.LocalSkills;
        const sources = yield* SkillSources.SkillSources;
        const orgId = yield* seedOrganization("org-no-message");
        yield* local.createSource(orgId, { id: sid("quiet"), name: "Quiet" });
        const { skill: first } = yield* templated(orgId, author, sid("quiet"), {
          name: "tidy",
          description: "Tidies",
        });
        const request = yield* Schema.decodeEffect(Skill.SaveSkill)({
          baseCommit: first.version.commit,
          files: [text("SKILL.md", TestGit.skillMd("tidy", "Tidies up"))],
        });
        yield* local.save(orgId, author, sid("quiet"), "tidy", request);

        const history = yield* sources.history(orgId, sid("quiet"), "tidy");
        expect(history.entries.map((entry) => [entry.message, entry.author?.name])).toEqual([
          [null, "Olivia"],
          ["Create tidy", "Olivia"],
        ]);
      }),
    );

    it.effect("rejects a save whose SKILL.md serving would not accept", () =>
      Effect.gen(function* () {
        const local = yield* LocalSkills.LocalSkills;
        const orgId = yield* seedOrganization("org-invalid");
        yield* local.createSource(orgId, { id: sid("strict"), name: "Strict" });
        const { skill: created } = yield* templated(orgId, author, sid("strict"), {
          name: "ok",
          description: "Fine",
        });
        const save = (files: ReadonlyArray<Skill.DraftFile>) =>
          local
            .save(orgId, author, sid("strict"), "ok", { baseCommit: created.version.commit, message: "x", files })
            .pipe(Effect.flip);

        const renamed = yield* save([text("SKILL.md", TestGit.skillMd("other", "Wrong name"))]);
        expect(renamed._tag).toBe("SkillInvalid");
        expect(renamed.message).toContain("SKILL.md");
        const noDescription = yield* save([text("SKILL.md", "---\nname: ok\n---\n\nbody\n")]);
        expect(noDescription._tag).toBe("SkillInvalid");
        const noSkillMd = yield* save([text("README.md", "hi\n")]);
        expect(noSkillMd.message).toContain("needs a SKILL.md");
        // a hash of no file the skill or its origin holds is not read
        const foreign = yield* save([
          text("SKILL.md", TestGit.skillMd("ok", "Fine")),
          { path: "x.bin", executable: false, content: Skill.FileContent.cases.Stored.make({ hash: "0".repeat(64) }) },
        ]);
        expect(foreign.message).toContain("x.bin");

        expect(yield* local.validate({ name: "ok", skillMd: TestGit.skillMd("ok", "Fine") })).toEqual({ problems: [] });
        const problems = yield* local.validate({ name: "ok", skillMd: TestGit.skillMd("nope", "Fine") });
        expect(problems.problems.length).toBeGreaterThan(0);
      }),
    );

    it.effect("forks a Git skill with its origin and tells when upstream moved past the fork point", () =>
      Effect.gen(function* () {
        const local = yield* LocalSkills.LocalSkills;
        const sources = yield* SkillSources.SkillSources;
        const repo = yield* TestGit.make();
        const orgId = yield* seedOrganization("org-fork");
        const v1 = yield* repo.commit({ ...alpha("v1 guide\n"), "beta/SKILL.md": TestGit.skillMd("beta", "Beta") });
        yield* sources.create(orgId, gitSource(repo.url, "upstream"), manager);

        const notLocal = yield* local
          .fork(orgId, author, sid("upstream"), "alpha", {
            target: Skill.LocalTarget.cases.Existing.make({ sourceId: sid("upstream") }),
            name: "alpha",
            createResource: false,
          })
          .pipe(Effect.flip);
        expect(notLocal._tag).toBe("SkillSourceNotLocal");

        const forked = yield* local.fork(orgId, author, sid("upstream"), "alpha", {
          target: Skill.LocalTarget.cases.New.make({ id: sid("forks"), name: "Forks" }),
          name: "my-alpha",
          createResource: false,
        });
        expect(forked).toMatchObject({ sourceId: "forks", skillName: "my-alpha", resourceId: null });
        const fork = yield* sources.skill(orgId, sid("forks"), "my-alpha", Option.none());
        expect(fork.frontmatter).toEqual({ name: "my-alpha", description: "Does alpha things" });
        expect(fork.version.origin).toEqual({ sourceId: "upstream", skillName: "alpha", commit: v1 });
        expect(fork.files.map((file) => file.path)).toEqual(["SKILL.md", "guide.md"]);

        expect(yield* local.upstream(orgId, sid("forks"), "my-alpha")).toMatchObject({
          changed: false,
          problem: null,
          forkPoint: { commit: v1 },
          current: { commit: v1 },
        });
        expect(yield* local.upstream(orgId, sid("upstream"), "alpha")).toBeNull();

        // upstream changes beta only: alpha's files stay, so nothing changed for the fork
        yield* repo.commit({ ...alpha("v1 guide\n"), "beta/SKILL.md": TestGit.skillMd("beta", "Beta 2") });
        yield* sources.check(orgId, sid("upstream"));
        expect((yield* local.upstream(orgId, sid("forks"), "my-alpha"))?.changed).toBe(false);

        const v3 = yield* repo.commit({ ...alpha("v3 guide\n"), "beta/SKILL.md": TestGit.skillMd("beta", "Beta 2") });
        yield* sources.check(orgId, sid("upstream"));
        expect(yield* local.upstream(orgId, sid("forks"), "my-alpha")).toMatchObject({
          changed: true,
          forkPoint: { commit: v1 },
          current: { commit: v3 },
        });

        // take upstream's guide (kept by its hash) and mark v3 merged: the fork is current again
        const upstreamGuide = (yield* sources.contents(orgId, sid("upstream"), "alpha", Option.none())).files.find(
          (file) => file.path === "guide.md",
        );
        const merged = yield* local.save(orgId, author, sid("forks"), "my-alpha", {
          baseCommit: fork.version.commit,
          message: "Take upstream guide",
          originCommit: Skill.CommitSha.make(v3),
          files: [
            text("SKILL.md", fork.skillMd),
            {
              path: "guide.md",
              executable: false,
              content: Skill.FileContent.cases.Stored.make({ hash: upstreamGuide?.hash ?? "" }),
            },
          ],
        });
        expect(merged.version.origin?.commit).toBe(v3);
        expect((yield* local.upstream(orgId, sid("forks"), "my-alpha"))?.changed).toBe(false);

        // forking the same name into the same source again is refused
        const twice = yield* local
          .fork(orgId, author, sid("upstream"), "alpha", {
            target: Skill.LocalTarget.cases.Existing.make({ sourceId: sid("forks") }),
            name: "my-alpha",
            createResource: false,
          })
          .pipe(Effect.flip);
        expect(twice._tag).toBe("SkillExists");
      }).pipe(Effect.scoped),
    );
  });
});

const baseUrl = HttpServer.addressFormattedWith((address) => Effect.succeed(address.replace("0.0.0.0", "127.0.0.1")));

/** The live clock, for the server under test, so the MCP SDK's streams and timers run on real time. */
const layerLiveClock = Layer.effect(Clock.Clock, TestClock.withLive(Effect.service(Clock.Clock)));

const isResourcesChanged = (notification: McpClient.Notification) =>
  McpClient.Notification.$is("ListChanged")(notification) && notification.list === "resources";

const isUpdated = (uri: string) => (notification: McpClient.Notification) =>
  McpClient.Notification.$is("ResourceUpdated")(notification) && notification.uri === uri;

/** Runs `trigger` until `received` holds what `wanted` matches: a listen stream opens a little late. */
const untilNotified = (
  trigger: Effect.Effect<void>,
  received: Queue.Queue<McpClient.Notification>,
  wanted: (notification: McpClient.Notification) => boolean,
) =>
  Effect.gen(function* () {
    for (;;) {
      yield* trigger;
      yield* Effect.sleep("100 millis");
      if ((yield* Queue.clear(received)).some(wanted)) {
        return;
      }
    }
  }).pipe(Effect.timeout("10 seconds"));

describe("/mcp local skills", () => {
  it.layer(TestServer.layer.pipe(Layer.provide(layerLiveClock)))((it) => {
    it.effect(
      "serves an edited fork like an imported skill and tells listening clients when it is saved",
      () =>
        Effect.gen(function* () {
          const local = yield* LocalSkills.LocalSkills;
          const sources = yield* SkillSources.SkillSources;
          const configuration = yield* Configuration.Configuration;
          const organizations = yield* Organizations.Organizations;
          const repo = yield* TestGit.make();
          yield* repo.commit({ "alpha/SKILL.md": TestGit.skillMd("alpha", "Does alpha things") });
          const userId = yield* TestServer.seedUser("fiona", {
            organization: { id: "org-mcp-local", name: "Local", role: "owner" },
          });
          const membership = yield* organizations
            .membership(userId)
            .pipe(Effect.flatMap(Effect.fromOption), Effect.orDie);
          yield* sources.create(membership.id, gitSource(repo.url, "upstream"), manager);
          const forked = yield* local.fork(membership.id, author, sid("upstream"), "alpha", {
            target: Skill.LocalTarget.cases.New.make({ id: sid("ours"), name: "Ours" }),
            name: "our-alpha",
            createResource: true,
          });
          expect(forked.resourceId).toBe("our-alpha");
          yield* configuration.createRule(membership, userId, {
            name: "Enable our-alpha",
            owner: Rule.Owner.cases.Org.make({}),
            // SAFETY: the fork created this resource.
            on: [Bundle.Item.cases.Resource.make({ resourceId: "our-alpha" as Resource.ResourceId })],
            mode: "default",
          });
          const created = yield* TestServer.createToken(
            userId,
            {
              name: "agent",
              client: Client.ClientChoice.cases.New.make({ name: "fiona-laptop" }),
            },
            membership.id,
          );
          const received = yield* Queue.unbounded<McpClient.Notification>();
          const url = yield* baseUrl;
          const client = yield* TestServer.mcpClient({
            url: `${url}/mcp`,
            headers: { authorization: `Bearer ${created.secret}` },
            onNotification: (notification) => Queue.offer(received, notification),
          }).pipe(Effect.provide(FetchHttpClient.layer));

          const before = yield* client.readSkill("skill://our-alpha/SKILL.md");
          expect(before.text).toContain("name: our-alpha");

          // saves until the listen stream, which opens a little late, hears one
          let base = forked.commit;
          let n = 0;
          const edit = Effect.gen(function* () {
            n += 1;
            const saved = yield* local.save(membership.id, author, sid("ours"), "our-alpha", {
              baseCommit: base,
              message: `Edit ${n}`,
              files: [
                text("SKILL.md", TestGit.skillMd("our-alpha", "Ours now", `# Edited ${n}\n`)),
                text("notes.md", "added\n"),
              ],
            });
            base = saved.version.commit;
          }).pipe(Effect.orDie);
          yield* untilNotified(edit, received, isResourcesChanged);
          // A stream that asked for the skill's files hears that they changed.
          yield* client.subscribeResource("skill://our-alpha/SKILL.md");
          yield* untilNotified(edit, received, isUpdated("skill://our-alpha/SKILL.md"));

          const listed = yield* client.listSkills;
          expect(listed.map((skill) => [skill.uri, skill.frontmatter])).toEqual([
            ["skill://our-alpha/SKILL.md", { name: "our-alpha", description: "Ours now" }],
          ]);
          const after = yield* client.readSkill("skill://our-alpha/SKILL.md");
          expect(after.verified).toBe(true);
          expect(after.text).toContain(`# Edited ${n}`);
          const notes = yield* client.readSkill("skill://our-alpha/SKILL.md", "notes.md");
          expect(notes).toMatchObject({ verified: true, text: "added\n" });
        }).pipe(Effect.scoped, TestClock.withLive),
      30_000,
    );

    it.effect(
      "tells listening clients when a rule adds a skill",
      () =>
        Effect.gen(function* () {
          const sources = yield* SkillSources.SkillSources;
          const configuration = yield* Configuration.Configuration;
          const organizations = yield* Organizations.Organizations;
          const repo = yield* TestGit.make();
          yield* repo.commit({
            "alpha/SKILL.md": TestGit.skillMd("alpha", "Does alpha things"),
            "beta/SKILL.md": TestGit.skillMd("beta", "Does beta things"),
          });
          const userId = yield* TestServer.seedUser("gus", {
            organization: { id: "org-mcp-rules", name: "Rules", role: "owner" },
          });
          const membership = yield* organizations
            .membership(userId)
            .pipe(Effect.flatMap(Effect.fromOption), Effect.orDie);
          yield* sources.create(membership.id, gitSource(repo.url, "team", true), manager);
          const add = (resourceId: string) =>
            configuration
              .createRule(membership, userId, {
                name: `Enable ${resourceId}`,
                owner: Rule.Owner.cases.Org.make({}),
                // SAFETY: the import created a resource per skill, named after it.
                on: [Bundle.Item.cases.Resource.make({ resourceId: resourceId as Resource.ResourceId })],
                mode: "default",
              })
              .pipe(Effect.asVoid, Effect.orDie);
          yield* add("alpha");
          const created = yield* TestServer.createToken(
            userId,
            { name: "agent", client: Client.ClientChoice.cases.New.make({ name: "gus-laptop" }) },
            membership.id,
          );
          const received = yield* Queue.unbounded<McpClient.Notification>();
          const url = yield* baseUrl;
          const client = yield* TestServer.mcpClient({
            url: `${url}/mcp`,
            headers: { authorization: `Bearer ${created.secret}` },
            onNotification: (notification) => Queue.offer(received, notification),
          }).pipe(Effect.provide(FetchHttpClient.layer));
          expect((yield* client.listSkills).map((skill) => skill.uri)).toEqual(["skill://alpha/SKILL.md"]);
          yield* client.subscribeResource("skill://index.json");

          // a resync on a new stream is a list change too; only a change sends the index's update
          yield* untilNotified(add("beta"), received, isUpdated("skill://index.json"));
          expect((yield* client.listSkills).map((skill) => skill.uri).toSorted()).toEqual([
            "skill://alpha/SKILL.md",
            "skill://beta/SKILL.md",
          ]);
        }).pipe(Effect.scoped, TestClock.withLive),
      30_000,
    );
  });
});
