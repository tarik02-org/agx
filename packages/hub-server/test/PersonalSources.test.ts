import * as HubApi from "@agx-hub/domain/HubApi";
import * as Bundle from "@agx-hub/domain/Bundle";
import * as Credential from "@agx-hub/domain/Credential";
import * as Resource from "@agx-hub/domain/Resource";
import * as Rule from "@agx-hub/domain/Rule";
import * as Skill from "@agx-hub/domain/Skill";
import type * as Session from "@agx-hub/domain/Session";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Ref from "effect/Ref";
import * as SqlClient from "effect/sql/SqlClient";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as HttpApiClient from "effect/http-api/HttpApiClient";
import * as Configuration from "../src/Configuration.ts";
import * as GitCredentials from "../src/GitCredentials.ts";
import * as LocalSkills from "../src/LocalSkills.ts";
import * as Organizations from "../src/Organizations.ts";
import * as SkillSources from "../src/SkillSources.ts";
import * as UpstreamCredentials from "../src/UpstreamCredentials.ts";
import type * as MemberAccess from "../src/MemberAccess.ts";
import * as TestGit from "./TestGit.ts";
import * as TestGitHttp from "./TestGitHttp.ts";
import * as TestServer from "./TestServer.ts";

// SAFETY: test fixtures, valid slugs.
const sid = (id: string) => id as Skill.SkillSourceId;

const text = (path: string, content: string): Skill.DraftFile => ({
  path,
  executable: false,
  content: Skill.FileContent.cases.Text.make({ text: content }),
});

const skillMd = (name: string) => `---\nname: ${name}\ndescription: Jots things down\n---\n\nWrite it down.\n`;

/** A skill written into an existing source, for checking who may. */
const nope = (sourceId: Skill.SkillSourceId): Skill.CreateLocalSkill => ({
  target: Skill.LocalTarget.cases.Existing.make({ sourceId }),
  name: "nope",
  message: "Create nope",
  files: [text("SKILL.md", "---\nname: nope\ndescription: Nope\n---\n")],
});

const spec = (url: string, id: string, overrides: Partial<Skill.CreateSkillSource> = {}): Skill.CreateSkillSource => ({
  id: sid(id),
  name: id,
  repositoryUrl: url,
  subpath: "",
  policy: "branch",
  ref: "main",
  credentialId: null,
  createResources: true,
  ...overrides,
});

const memberOf = (userId: Session.UserId) =>
  Effect.flatMap(Organizations.Organizations, (organizations) =>
    organizations.membership(userId).pipe(
      Effect.flatMap(Effect.fromOption),
      Effect.orDie,
      Effect.map((membership): MemberAccess.Member => ({ userId, membership })),
    ),
  );

/** The API as `userId`, signed in with a browser session. */
const clientAs = (userId: Session.UserId) =>
  Effect.gen(function* () {
    const cookie = yield* TestServer.signIn(userId);
    return yield* HttpApiClient.make(HubApi.HubApi, {
      transformClient: HttpClient.mapRequest(HttpClientRequest.setHeader("cookie", cookie)),
    });
  });

describe("personal Git credentials", () => {
  it.layer(
    TestServer.layerServices.pipe(Layer.provideMerge(TestGitHttp.layer.pipe(Layer.provide(NodeServices.layer)))),
  )((it) => {
    it.effect("fetch only their owner's personal source, whose skills stay theirs", () =>
      Effect.gen(function* () {
        const http = yield* TestGitHttp.GitHttp;
        const sources = yield* SkillSources.SkillSources;
        const credentials = yield* UpstreamCredentials.UpstreamCredentials;
        const configuration = yield* Configuration.Configuration;
        const repo = yield* TestGit.make();
        const first = yield* repo.commit({ "alpha/SKILL.md": TestGit.skillMd("alpha", "Does alpha things") });
        yield* Ref.set(http.root, repo.root);
        yield* Ref.set(http.expected, GitCredentials.bearerHeaders("mine-token").headers[0]?.[1] ?? null);
        const url = `${http.base}/skills.git`;

        const organization = { id: "org-personal-git", name: "Personal Git", role: "owner" as const };
        const ownerId = yield* TestServer.seedUser("pg-owner", { organization });
        const memberId = yield* TestServer.seedUser("pg-member", { organization: { ...organization, role: "member" } });
        const otherId = yield* TestServer.seedUser("pg-other", { organization: { ...organization, role: "member" } });
        const member = yield* memberOf(memberId);
        const other = yield* memberOf(otherId);
        const orgId = member.membership.id;

        // a member makes one, a token bound to no server
        const token = yield* credentials.create(member, {
          name: "My Git token",
          owner: Credential.NewOwner.cases.Me.make({}),
          secret: Credential.SecretInput.cases.Bearer.make({ token: "mine-token" }),
        });
        expect(token).toMatchObject({
          owner: Credential.Owner.cases.User.make({ userId: memberId }),
          kind: "bearer",
          resourceId: null,
          connection: null,
        });
        const oauth = yield* credentials
          .create(member, {
            name: "No",
            owner: Credential.NewOwner.cases.Me.make({}),
            secret: Credential.SecretInput.cases.None.make({}),
          })
          .pipe(Effect.flip);
        expect(oauth._tag).toBe("InvalidRequest");
        // others do not see it
        expect((yield* credentials.list(other)).map((credential) => credential.id)).not.toContain(token.id);

        // it never fetches for the organization's source, nor for someone else's
        const shared = yield* sources.preview(orgId, spec(url, "x", { credentialId: token.id })).pipe(Effect.flip);
        expect(shared.message).toContain("personal credential");
        const foreign = yield* sources
          .preview(orgId, spec(url, "x", { credentialId: token.id }), otherId)
          .pipe(Effect.flip);
        expect(foreign.message).toContain("of the source's owner");

        // a source fetched with it is its owner's, and so are its skill resources
        const source = yield* sources.create(orgId, spec(url, "mine", { credentialId: token.id }), {
          userId: memberId,
          manager: false,
        });
        expect(source).toMatchObject({ ownerId: memberId, lockedCommit: first });
        const resources = yield* configuration.listResources(orgId);
        const alpha = resources.find(
          (resource) => Resource.ResourceSpec.guards.Skill(resource.spec) && resource.spec.sourceId === "mine",
        );
        expect(alpha?.ownerId).toBe(memberId);

        // checks fetch with the owner's credential too
        const second = yield* repo.commit({
          "alpha/SKILL.md": TestGit.skillMd("alpha", "Does alpha things"),
          "beta/SKILL.md": TestGit.skillMd("beta", "Later"),
        });
        expect((yield* sources.check(orgId, source.id)).lockedCommit).toBe(second);

        // the owner and managers see it; other members do not
        const viewers = [
          { userId: memberId, manager: false },
          { userId: ownerId, manager: true },
          { userId: otherId, manager: false },
        ];
        const seen = yield* Effect.forEach(viewers, (viewer) =>
          Effect.map(sources.list(orgId, viewer), (listed) => listed.some((candidate) => candidate.id === "mine")),
        );
        expect(seen).toEqual([true, true, false]);
        const hidden = yield* sources
          .access(orgId, source.id, { userId: otherId, manager: false }, false)
          .pipe(Effect.flip);
        expect(hidden._tag).toBe("SkillSourceNotFound");

        // an organization's source cannot switch to it
        yield* Ref.set(http.expected, null);
        const orgSource = yield* sources.create(orgId, spec(url, "org-wide", { createResources: false }), {
          userId: ownerId,
          manager: true,
        });
        expect(orgSource.ownerId).toBeNull();
        const switched = yield* sources.update(orgId, orgSource.id, { credentialId: token.id }).pipe(Effect.flip);
        expect(switched.message).toContain("personal credential");
      }).pipe(Effect.scoped),
    );

    it.effect("check who may create a source whichever way it is created", () =>
      Effect.gen(function* () {
        const http = yield* TestGitHttp.GitHttp;
        const sources = yield* SkillSources.SkillSources;
        const credentials = yield* UpstreamCredentials.UpstreamCredentials;
        const repo = yield* TestGit.make();
        yield* repo.commit({ "alpha/SKILL.md": TestGit.skillMd("alpha", "Does alpha things") });
        yield* Ref.set(http.root, repo.root);
        yield* Ref.set(http.expected, null);
        const url = `${http.base}/skills.git`;
        const organization = { id: "org-create-checks", name: "Create checks", role: "owner" as const };
        const ownerId = yield* TestServer.seedUser("cc-owner", { organization });
        const memberId = yield* TestServer.seedUser("cc-member", { organization: { ...organization, role: "member" } });
        const owner = yield* memberOf(ownerId);
        const orgId = owner.membership.id;
        const asMember = { userId: memberId, manager: false };

        const orgToken = yield* credentials.create(owner, {
          name: "Org Git",
          owner: Credential.NewOwner.cases.Org.make({}),
          secret: Credential.SecretInput.cases.Bearer.make({ token: "org-token" }),
        });
        const sharedUse = yield* sources
          .create(orgId, spec(url, "via-shared", { credentialId: orgToken.id, personal: true }), asMember)
          .pipe(Effect.flip);
        expect(sharedUse._tag).toBe("Forbidden");
        const orgWide = yield* sources.create(orgId, spec(url, "org-by-member"), asMember).pipe(Effect.flip);
        expect(orgWide._tag).toBe("Forbidden");

        // A manager's own credential makes their own source, as hub_import_skills does it.
        yield* Ref.set(http.expected, GitCredentials.bearerHeaders("owner-token").headers[0]?.[1] ?? null);
        const ownersToken = yield* credentials.create(owner, {
          name: "Owner's Git",
          owner: Credential.NewOwner.cases.Me.make({}),
          secret: Credential.SecretInput.cases.Bearer.make({ token: "owner-token" }),
        });
        const personal = yield* sources.create(orgId, spec(url, "owners-own", { credentialId: ownersToken.id }), {
          userId: ownerId,
          manager: true,
        });
        expect(personal.ownerId).toBe(ownerId);
      }).pipe(Effect.scoped),
    );
  });
});

describe("personal skill sources over the API", () => {
  it.layer(TestServer.layer)((it) => {
    it.effect("members add, write and see only their own; managers see and change all", () =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const organization = { id: "org-personal-api", name: "Personal API", role: "owner" as const };
        const ownerId = yield* TestServer.seedUser("pa-owner", { organization });
        const memberId = yield* TestServer.seedUser("pa-member", { organization: { ...organization, role: "member" } });
        const otherId = yield* TestServer.seedUser("pa-other", { organization: { ...organization, role: "member" } });
        const asOwner = yield* clientAs(ownerId);
        const asMember = yield* clientAs(memberId);
        const asOther = yield* clientAs(otherId);

        const local = yield* LocalSkills.LocalSkills;
        // SAFETY: the organization seeded above.
        const orgId = organization.id as Session.OrganizationId;
        const source = yield* local.createSource(
          orgId,
          { id: sid("my-notes"), name: "My notes", personal: true },
          memberId,
        );
        expect(source.ownerId).toBe(memberId);

        const write = (target: Skill.LocalTarget, name: string, files = [text("SKILL.md", skillMd(name))]) =>
          asMember.skills.createSkill({
            payload: { target, name, message: `Create ${name}`, files, turnOnWhen: { path: ["/work/notes"] } },
          });
        const created = yield* write(Skill.LocalTarget.cases.Existing.make({ sourceId: source.id }), "jot");
        const [resource] = yield* sql<{ owner_user_id: string | null }>`
          SELECT owner_user_id FROM resources WHERE organization_id = ${organization.id} AND id = ${created.resourceId}
        `;
        expect(resource?.owner_user_id).toBe(memberId);

        // turned on for the member where they wrote it, as a rule of theirs with those conditions
        const rules = yield* asMember.rules.list();
        expect(
          rules.filter((rule) =>
            rule.targets.some(
              (target) => Bundle.Item.guards.Resource(target) && target.resourceId === created.resourceId,
            ),
          ),
        ).toMatchObject([{ owner: Rule.Owner.cases.User.make({}), when: { path: ["/work/notes"] }, action: "add" }]);

        // a skill written into a new source makes the source, the writer's own, with it
        const fresh = yield* write(
          Skill.LocalTarget.cases.New.make({ id: sid("jottings"), name: "Jottings" }),
          "scrawl",
        );
        expect(fresh.sourceId).toBe("jottings");
        expect((yield* asMember.skills.get({ params: { sourceId: fresh.sourceId } })).source.ownerId).toBe(memberId);

        // a failed write leaves no source, resource or rule behind
        const countOf = (table: "skill_sources" | "resources" | "rules") =>
          Effect.map(
            sql<{ n: number }>`SELECT count(*)::int AS n FROM ${sql(table)} WHERE organization_id = ${organization.id}`,
            (rows) => rows[0]?.n ?? 0,
          );
        const before = [yield* countOf("skill_sources"), yield* countOf("resources"), yield* countOf("rules")];
        const clash = yield* write(Skill.LocalTarget.cases.Existing.make({ sourceId: source.id }), "jot").pipe(
          Effect.flip,
        );
        expect(clash._tag).toBe("SkillExists");
        const invalid = yield* write(
          Skill.LocalTarget.cases.New.make({ id: sid("broken"), name: "Broken" }),
          "broken",
          [text("SKILL.md", skillMd("other"))],
        ).pipe(Effect.flip);
        expect(invalid._tag).toBe("SkillInvalid");
        const takenId = yield* write(Skill.LocalTarget.cases.New.make({ id: source.id, name: "Again" }), "again").pipe(
          Effect.flip,
        );
        expect(takenId._tag).toBe("SkillSourceIdTaken");
        expect([yield* countOf("skill_sources"), yield* countOf("resources"), yield* countOf("rules")]).toEqual(before);

        // another member neither sees nor changes it
        expect((yield* asOther.skills.list()).map((candidate) => candidate.id)).not.toContain("my-notes");
        const unseen = yield* asOther.skills.get({ params: { sourceId: source.id } }).pipe(Effect.flip);
        expect(unseen._tag).toBe("SkillSourceNotFound");
        const unwritable = yield* asOther.skills.createSkill({ payload: nope(source.id) }).pipe(Effect.flip);
        expect(unwritable._tag).toBe("SkillSourceNotFound");

        // a manager sees and changes it
        expect((yield* asOwner.skills.list()).map((candidate) => candidate.id)).toContain("my-notes");
        yield* asOwner.skills.update({ params: { sourceId: source.id }, payload: { name: "Renamed" } });

        // a member cannot write to the organization's local source
        const team = yield* local.createSource(orgId, { id: sid("team"), name: "Team" });
        expect(team.ownerId).toBeNull();
        const forbidden = yield* asMember.skills.createSkill({ payload: nope(team.id) }).pipe(Effect.flip);
        expect(forbidden._tag).toBe("Forbidden");
      }),
    );
  });
});

/** The message `effect` fails with. */
const failure = (effect: Effect.Effect<unknown, { readonly message: string }>) =>
  Effect.map(Effect.flip(effect), (error) => error.message);

describe("skill tools for members", () => {
  it.layer(TestServer.layer.pipe(Layer.provideMerge(TestGitHttp.layer.pipe(Layer.provide(NodeServices.layer)))))(
    (it) => {
      it.effect("import and write only into a member's own personal sources; managers' are the organization's", () =>
        Effect.gen(function* () {
          const http = yield* TestGitHttp.GitHttp;
          const sources = yield* SkillSources.SkillSources;
          const repo = yield* TestGit.make();
          yield* repo.commit({ "alpha/SKILL.md": TestGit.skillMd("alpha", "Does alpha things") });
          yield* Ref.set(http.root, repo.root);
          yield* Ref.set(http.expected, null);
          const url = `${http.base}/skills.git`;

          const org = { id: "org-skill-tools", name: "Skill tools", role: "member" as const };
          const member = yield* TestServer.harness("st-member", { organization: org, manage: true });
          const other = yield* TestServer.harness("st-other", { organization: org, manage: true });
          const admin = yield* TestServer.harness("st-admin", {
            organization: { ...org, role: "admin" },
            manage: true,
          });
          const asMember = yield* TestServer.connect(member.secret);
          const asOther = yield* TestServer.connect(other.secret);
          const asAdmin = yield* TestServer.connect(admin.secret);
          const ownerOf = (sourceId: string) =>
            Effect.map(sources.get(member.membership.id, sid(sourceId)), (detail) => detail.source.ownerId);

          // a member's import is their own personal source
          yield* asMember.callTool("hub_import_skills", { repository_url: url, preview: true });
          yield* asMember.callTool("hub_import_skills", { repository_url: url, id: "mine" });
          expect(yield* ownerOf("mine")).toBe(member.userId);

          // their new local source and its skill too; others may not write into it
          yield* asMember.callTool("hub_edit_skill", {
            source_id: "notebook",
            skill: "notes",
            action: "create",
            source_name: "Notebook",
            description: "Takes notes. Use when asked to remember something.",
          });
          expect(yield* ownerOf("notebook")).toBe(member.userId);
          const files = [{ path: "references/more.md", text: "More." }];
          yield* asMember.callTool("hub_edit_skill", {
            source_id: "notebook",
            skill: "notes",
            message: "Add more",
            files,
          });
          expect(
            yield* failure(
              asOther.callTool("hub_edit_skill", { source_id: "notebook", skill: "notes", message: "Mine", files }),
            ),
          ).toContain("notebook");

          // an admin's new source is the organization's, which members do not write into
          yield* asAdmin.callTool("hub_edit_skill", {
            source_id: "team",
            skill: "release",
            action: "create",
            source_name: "Team",
            description: "Writes release notes. Use when preparing a release.",
          });
          expect(yield* ownerOf("team")).toBeNull();
          expect(
            yield* failure(
              asMember.callTool("hub_edit_skill", { source_id: "team", skill: "release", message: "Mine", files }),
            ),
          ).toContain("Only owners and admins change the organization's skill sources");
          yield* asAdmin.callTool("hub_import_skills", { repository_url: url, id: "org-wide" });
          expect(yield* ownerOf("org-wide")).toBeNull();
        }).pipe(Effect.scoped),
      );
    },
  );
});
