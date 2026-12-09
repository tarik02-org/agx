import * as Bundle from "@agx-hub/domain/Bundle";
import * as Credential from "@agx-hub/domain/Credential";
import * as Client from "@agx-hub/domain/Client";
import * as Resource from "@agx-hub/domain/Resource";
import * as Rule from "@agx-hub/domain/Rule";
import type * as Session from "@agx-hub/domain/Session";
import type * as Skill from "@agx-hub/domain/Skill";
import { makeMcpClient } from "@agx-hub/mcp/McpClientLive";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Base64 from "effect/encoding/Base64";
import * as Layer from "effect/Layer";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Ref from "effect/Ref";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpServer from "effect/http/HttpServer";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as Configuration from "../src/Configuration.ts";
import * as Git from "../src/Git.ts";
import { makeGit } from "../src/GitLive.ts";
import * as GitCredentials from "../src/GitCredentials.ts";
import * as Organizations from "../src/Organizations.ts";
import * as SkillNames from "../src/SkillNames.ts";
import * as SkillSources from "../src/SkillSources.ts";
import * as UpstreamCredentials from "../src/UpstreamCredentials.ts";
import * as TestGit from "./TestGit.ts";
import * as TestGitHttp from "./TestGitHttp.ts";
import * as TestServer from "./TestServer.ts";

// SAFETY: test fixtures, valid slugs.
const sid = (id: string) => id as Skill.SkillSourceId;
// SAFETY: test fixtures, valid slugs.
const rid = (id: string) => id as Resource.ResourceId;

// SAFETY: a test fixture; an organization's source records no owner, so the ID only has to be a string.
const manager: SkillSources.Viewer = { userId: "test-manager" as Session.UserId, manager: true };

const ref = (resourceId: string, sourceId: string, skillName: string, servedName = skillName): SkillNames.NamedRef => ({
  resourceId: rid(resourceId),
  sourceId,
  skillName,
  servedName,
});

const spec = (url: string, id: string, overrides: Partial<Skill.CreateSkillSource> = {}): Skill.CreateSkillSource => ({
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

const basic = (text: string) => Base64.encode(new TextEncoder().encode(text));

const tree: TestGit.Tree = { "alpha/SKILL.md": TestGit.skillMd("alpha", "Does alpha things") };

describe("SkillNames.resolveNames", () => {
  it("serves the first claim to each served name and reports the others", () => {
    const { served, conflicts } = SkillNames.resolveNames([
      ref("a", "team", "alpha"),
      ref("b", "vendor", "alpha"),
      ref("c", "vendor", "alpha", "alpha-vendor"),
      ref("d", "team", "beta", "alpha"),
    ]);
    expect(served.map((entry) => [entry.resourceId, entry.servedName])).toEqual([
      ["a", "alpha"],
      ["c", "alpha-vendor"],
    ]);
    expect(conflicts).toEqual([
      { servedName: "alpha", resourceId: "b", keptBy: "a" },
      { servedName: "alpha", resourceId: "d", keptBy: "a" },
    ]);
  });

  it("serves the same skill of the same source under one name once, without a conflict", () => {
    expect(SkillNames.resolveNames([ref("a", "team", "alpha"), ref("b", "team", "alpha")])).toEqual({
      served: [ref("a", "team", "alpha")],
      conflicts: [],
    });
  });
});

describe("Git auth", () => {
  const auth: Git.Auth = GitCredentials.bearerHeaders("ghp_secret_token");

  it("hands headers to git in the environment, scoped to the repository's origin", () => {
    expect(auth.headers).toEqual([["Authorization", `Basic ${basic("x-access-token:ghp_secret_token")}`]]);
    expect(Object.fromEntries(Git.authEnvironment("https://git.example.com/org/repo.git", auth))).toEqual({
      GIT_CONFIG_COUNT: "1",
      GIT_CONFIG_KEY_0: "http.https://git.example.com/.extraHeader",
      GIT_CONFIG_VALUE_0: `Authorization: Basic ${basic("x-access-token:ghp_secret_token")}`,
    });
    expect(Git.authEnvironment("git@example.com:org/repo.git", auth)).toEqual([]);
    expect(Git.authEnvironment("https://git.example.com/repo.git", undefined)).toEqual([]);
  });

  it("redacts header values and their parts", () => {
    const value = auth.headers[0]?.[1] ?? "";
    const encoded = value.split(" ")[1] ?? "";
    expect(Git.redact(`fatal: header ${value} and ${encoded} rejected`, auth)).toBe(
      "fatal: header [redacted] and [redacted] rejected",
    );
    expect(Git.redact("no secrets here", undefined)).toBe("no secrets here");
  });
});

/** A spawner that records the arguments and environment of every command it runs. */
const recording = Effect.gen(function* () {
  const real = yield* ChildProcessSpawner.ChildProcessSpawner;
  const commands = yield* Ref.make<
    ReadonlyArray<{
      readonly args: ReadonlyArray<unknown>;
      readonly env: ChildProcess.CommandOptions["env"];
      readonly extendEnv: ChildProcess.CommandOptions["extendEnv"];
    }>
  >([]);
  const record = (command: ChildProcess.Command) =>
    ChildProcess.isStandardCommand(command)
      ? Ref.update(commands, (all) => [
          ...all,
          { args: command.args, env: command.options.env, extendEnv: command.options.extendEnv },
        ])
      : Effect.void;
  const spawner = ChildProcessSpawner.ChildProcessSpawner.of({
    ...real,
    spawn: (command) => Effect.andThen(record(command), real.spawn(command)),
  });
  return { spawner, commands };
});

describe("private skill repositories", () => {
  it.layer(
    TestServer.layerServices.pipe(Layer.provideMerge(TestGitHttp.layer.pipe(Layer.provide(NodeServices.layer)))),
  )((it) => {
    it.effect("fetches with a shared token, sent as a header and never as an argument", () =>
      Effect.gen(function* () {
        const http = yield* TestGitHttp.GitHttp;
        const sources = yield* SkillSources.SkillSources;
        const credentials = yield* UpstreamCredentials.UpstreamCredentials;
        const organizations = yield* Organizations.Organizations;
        const repo = yield* TestGit.make();
        const first = yield* repo.commit(tree);
        yield* Ref.set(http.root, repo.root);
        const header = GitCredentials.bearerHeaders("s3cr3t-token").headers[0]?.[1] ?? "";
        yield* Ref.set(http.expected, header);
        const url = `${http.base}/skills.git`;

        const userId = yield* TestServer.seedUser("priv-owner", {
          organization: { id: "org-private", name: "Private", role: "owner" },
        });
        const membership = yield* organizations
          .membership(userId)
          .pipe(Effect.flatMap(Effect.fromOption), Effect.orDie);
        const member = { userId, membership };
        const token = yield* credentials.create(member, {
          name: "Git token",
          owner: Credential.SharedOwner.cases.Org.make({}),
          secret: Credential.SecretInput.cases.Bearer.make({ token: "s3cr3t-token" }),
        });
        const wrong = yield* credentials.create(member, {
          name: "Wrong token",
          owner: Credential.SharedOwner.cases.Org.make({}),
          secret: Credential.SecretInput.cases.Bearer.make({ token: "not-the-token" }),
        });
        const none = yield* credentials.create(member, {
          name: "Nothing",
          owner: Credential.SharedOwner.cases.Org.make({}),
          secret: Credential.SecretInput.cases.None.make({}),
        });

        // without a credential the server refuses
        const anonymous = yield* sources.preview(membership.id, spec(url, "x")).pipe(Effect.flip);
        expect(anonymous._tag).toBe("SkillImportFailed");

        // a wrong token fails, and the error does not carry it
        const refused = yield* sources
          .preview(membership.id, spec(url, "x", { credentialId: wrong.id }))
          .pipe(Effect.flip);
        expect(refused.message).not.toContain("not-the-token");
        expect(refused.message).not.toContain(basic("x-access-token:not-the-token"));

        const preview = yield* sources.preview(membership.id, spec(url, "x", { credentialId: token.id }));
        expect(preview.commit).toBe(first);
        const source = yield* sources.create(membership.id, spec(url, "private", { credentialId: token.id }), manager);
        expect(source.lockedCommit).toBe(first);
        expect(source.git?.credentialId).toBe(token.id);
        expect((yield* Ref.get(http.seen)).filter((seen) => seen === header).length).toBeGreaterThan(0);

        // checks fetch with it too
        const second = yield* repo.commit({ ...tree, "beta/SKILL.md": TestGit.skillMd("beta", "Later") });
        expect((yield* sources.check(membership.id, source.id)).lockedCommit).toBe(second);

        // credentials a source cannot use
        const kind = yield* sources.preview(membership.id, spec(url, "x", { credentialId: none.id })).pipe(Effect.flip);
        expect(kind.message).toContain("not a token or headers");
        const ssh = yield* sources
          .preview(membership.id, spec("git@example.com:org/skills.git", "x", { credentialId: token.id }))
          .pipe(Effect.flip);
        expect(ssh.message).toContain("HTTPS only");
        const other = yield* TestServer.seedUser("priv-other", {
          organization: { id: "org-private-other", name: "Other", role: "owner" },
        });
        const otherMembership = yield* organizations
          .membership(other)
          .pipe(Effect.flatMap(Effect.fromOption), Effect.orDie);
        const foreign = yield* sources
          .preview(otherMembership.id, spec(url, "x", { credentialId: token.id }))
          .pipe(Effect.flip);
        expect(foreign.message).toContain("No credential");
      }).pipe(Effect.scoped),
    );

    it.effect("keeps the secret out of git's arguments", () =>
      Effect.gen(function* () {
        const http = yield* TestGitHttp.GitHttp;
        const repo = yield* TestGit.make();
        const commit = yield* repo.commit(tree);
        yield* Ref.set(http.root, repo.root);
        const auth = GitCredentials.bearerHeaders("args-token");
        yield* Ref.set(http.expected, auth.headers[0]?.[1] ?? "");
        const { spawner, commands } = yield* recording;
        const git = yield* makeGit({ timeout: "30 seconds", protocols: ["http"] }).pipe(
          Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
        );
        const url = `${http.base}/skills.git`;
        const refs = yield* git.lsRemote(url, ["refs/heads/main"], auth);
        expect(refs).toEqual([{ commit, name: "refs/heads/main" }]);
        const checkout = yield* git.checkout(url, commit, auth);
        expect(checkout.entries.map((entry) => entry.path)).toEqual(["alpha/SKILL.md"]);

        const all = yield* Ref.get(commands);
        expect(all.length).toBeGreaterThan(2);
        const secret = auth.headers[0]?.[1] ?? "";
        for (const command of all) {
          const args = command.args.map(String).join(" ");
          expect(args).not.toContain("args-token");
          expect(args).not.toContain(secret.split(" ")[1]);
        }
        const authenticated = all.filter((command) => command.env?.["GIT_CONFIG_COUNT"] === "1");
        // ls-remote and fetch; init, checkout and ls-tree run without
        expect(authenticated).toHaveLength(2);
        expect(authenticated[0]?.env?.["GIT_CONFIG_VALUE_0"]).toBe(`Authorization: ${secret}`);
      }).pipe(Effect.scoped),
    );

    it.effect("fetches over https only, with none of agx hub's environment or the host's git config", () =>
      Effect.gen(function* () {
        const repo = yield* TestGit.make();
        const commit = yield* repo.commit(tree);
        const { spawner, commands } = yield* recording;
        const git = yield* makeGit({ timeout: "30 seconds" }).pipe(
          Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
        );
        for (const url of [repo.url, "ssh://example.com/org/skills.git", "git@example.com:org/skills.git"]) {
          const refused = yield* git.lsRemote(url, []).pipe(Effect.flip);
          expect(refused.description).toContain("https");
          expect((yield* git.checkout(url, commit).pipe(Effect.flip)).description).toContain("https");
        }
        expect(yield* Ref.get(commands)).toEqual([]);

        const local = yield* makeGit({ timeout: "30 seconds", protocols: ["file"] }).pipe(
          Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
        );
        yield* local.checkout(repo.url, commit);
        const all = yield* Ref.get(commands);
        expect(all.length).toBeGreaterThan(2);
        for (const command of all) {
          expect(command.extendEnv).toBe(false);
          expect(command.env).toMatchObject({
            GIT_CONFIG_NOSYSTEM: "1",
            GIT_CONFIG_GLOBAL: "/dev/null",
            GIT_SSH_COMMAND: "false",
            GIT_TERMINAL_PROMPT: "0",
          });
          expect(command.env?.["HOME"]).toContain("agx-hub-git-home-");
          expect(Object.keys(command.env ?? {}).filter((name) => name.startsWith("AGX_HUB_"))).toEqual([]);
          const args = command.args.map(String);
          expect(args).toContain("protocol.allow=never");
          expect(args).toContain("protocol.file.allow=always");
          expect(args).not.toContain("protocol.https.allow=always");
        }
      }).pipe(Effect.scoped),
    );

    it.effect("records where a pinned ref points now without moving the lock", () =>
      Effect.gen(function* () {
        const sources = yield* SkillSources.SkillSources;
        const http = yield* TestGitHttp.GitHttp;
        yield* Ref.set(http.expected, null);
        const repo = yield* TestGit.make();
        const first = yield* repo.commit(tree);
        yield* repo.tag("v1");
        const userId = yield* TestServer.seedUser("pin-owner", {
          organization: { id: "org-pinned", name: "Pinned", role: "owner" },
        });
        const membership = yield* (yield* Organizations.Organizations)
          .membership(userId)
          .pipe(Effect.flatMap(Effect.fromOption), Effect.orDie);
        const branch = yield* sources.create(
          membership.id,
          spec(repo.url, "pin-branch", { policy: "pinned" }),
          manager,
        );
        const tag = yield* sources.create(
          membership.id,
          spec(repo.url, "pin-tag", { policy: "pinned", ref: "v1" }),
          manager,
        );
        const sha = yield* sources.create(
          membership.id,
          spec(repo.url, "pin-sha", { policy: "pinned", ref: first }),
          manager,
        );
        expect([branch.lockedCommit, tag.lockedCommit, sha.lockedCommit]).toEqual([first, first, first]);

        const second = yield* repo.commit({ ...tree, "beta/SKILL.md": TestGit.skillMd("beta", "Later") });
        // the auto-updater leaves pinned sources alone
        yield* sources.checkAll;
        expect((yield* sources.get(membership.id, branch.id)).source.latestCommit).toBe(first);

        const checked = yield* sources.check(membership.id, branch.id);
        expect(checked.lockedCommit).toBe(first);
        expect(checked.latestCommit).toBe(second);
        expect(checked.skills.map((skill) => skill.name)).toEqual(["alpha"]);
        expect((yield* sources.get(membership.id, branch.id)).imports).toHaveLength(1);
        // the tag and the commit still point where they did
        expect((yield* sources.check(membership.id, tag.id)).latestCommit).toBe(first);
        expect((yield* sources.check(membership.id, sha.id)).latestCommit).toBe(first);
      }).pipe(Effect.scoped),
    );
  });
});

const baseUrl = HttpServer.addressFormattedWith((address) => Effect.succeed(address.replace("0.0.0.0", "127.0.0.1")));

describe("/mcp served skill names", () => {
  it.layer(TestServer.layer)((it) => {
    it.effect("serves each skill under its served name and one skill per name, the more specific rule's", () =>
      Effect.gen(function* () {
        const sources = yield* SkillSources.SkillSources;
        const configuration = yield* Configuration.Configuration;
        const organizations = yield* Organizations.Organizations;
        const team = yield* TestGit.make();
        yield* team.commit({ "alpha/SKILL.md": TestGit.skillMd("alpha", "The team's alpha") });
        const vendor = yield* TestGit.make();
        yield* vendor.commit({ "alpha/SKILL.md": TestGit.skillMd("alpha", "The vendor's alpha") });
        const userId = yield* TestServer.seedUser("dup-owner", {
          organization: { id: "org-dup", name: "Dup", role: "owner" },
        });
        const membership = yield* organizations
          .membership(userId)
          .pipe(Effect.flatMap(Effect.fromOption), Effect.orDie);
        yield* sources.create(membership.id, spec(team.url, "team"), manager);
        yield* sources.create(membership.id, spec(vendor.url, "vendor"), manager);
        // alpha-c serves the same skill as alpha-a under the same name: one skill, no conflict.
        for (const [id, sourceId, servedName] of [
          ["alpha-a", "team", "alpha"],
          ["alpha-b", "vendor", "alpha-vendor"],
          ["alpha-c", "team", null],
          ["alpha-d", "vendor", "alpha"],
        ] as const) {
          yield* TestServer.createResource(
            membership.id,
            {
              id: rid(id),
              name: id,
              description: "",
              spec: Resource.ResourceSpec.cases.Skill.make({ sourceId, skillName: "alpha", servedName }),
            },
            null,
          );
          yield* configuration.createRule(membership, userId, {
            owner: Rule.Owner.cases.Org.make({}),
            action: "add",
            targets: [Bundle.Item.cases.Resource.make({ resourceId: rid(id) })],
            mode: "default",
          });
        }
        const created = yield* TestServer.createToken(
          userId,
          {
            name: "agent",
            client: Client.ClientChoice.cases.New.make({ name: "dup-laptop" }),
          },
          membership.id,
        );
        const url = yield* baseUrl;
        const client = yield* makeMcpClient({
          url: `${url}/mcp`,
          headers: { authorization: `Bearer ${created.secret}` },
        }).pipe(Effect.provide(FetchHttpClient.layer));

        const listed = yield* client.listSkills;
        expect(listed.map((skill) => skill.uri)).toEqual(["skill://alpha/SKILL.md", "skill://alpha-vendor/SKILL.md"]);
        expect(listed.map((skill) => skill.frontmatter["name"])).toEqual(["alpha", "alpha-vendor"]);
        const renamed = yield* client.readSkill("skill://alpha-vendor/SKILL.md");
        expect(renamed.verified).toBe(true);
        expect(renamed.text).toContain("The vendor's alpha");
        const kept = yield* client.callTool("hub_get_skill", { name: "alpha" });
        expect(kept.content[0]).toMatchObject({ type: "text", text: expect.stringContaining("The team's alpha") });
        const getSkill = (yield* client.listTools).find((tool) => tool.name === "hub_get_skill");
        expect(getSkill?.description).toContain("- alpha-vendor: The vendor's alpha");
        // Both claims to "alpha" come from org rules: the older resource keeps it.
        expect((yield* client.callTool("hub_get_context")).structuredContent).toMatchObject({
          issues: [
            {
              kind: "skill_name_conflict",
              served_name: "alpha",
              resource_id: "alpha-d",
              kept_by: "alpha-a",
            },
          ],
        });

        // A rule of the user's own is more specific than the org's.
        yield* configuration.createRule(membership, userId, {
          owner: Rule.Owner.cases.User.make({}),
          action: "add",
          targets: [Bundle.Item.cases.Resource.make({ resourceId: rid("alpha-d") })],
          mode: "default",
        });
        const vendorAlpha = yield* client.callTool("hub_get_skill", { name: "alpha" });
        expect(vendorAlpha.content[0]).toMatchObject({
          type: "text",
          text: expect.stringContaining("The vendor's alpha"),
        });
        expect((yield* client.callTool("hub_get_context")).structuredContent).toMatchObject({
          issues: [
            {
              kind: "skill_name_conflict",
              served_name: "alpha",
              resource_id: "alpha-a",
              kept_by: "alpha-d",
            },
            {
              kind: "skill_name_conflict",
              served_name: "alpha",
              resource_id: "alpha-c",
              kept_by: "alpha-d",
            },
          ],
        });
      }).pipe(Effect.scoped),
    );
  });
});
