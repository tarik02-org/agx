import { Machine, Session, Skill } from "@agx-hub/domain";
import { describe, expect, it } from "@effect/vitest";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import * as TestClock from "effect/testing/TestClock";
import * as ApiTokens from "../src/ApiTokens.ts";
import * as BlobStore from "../src/BlobStore.ts";
import * as Cleanup from "../src/Cleanup.ts";
import * as ContextKeys from "../src/ContextKeys.ts";
import * as EventBus from "../src/EventBus.ts";
import * as LocalSkills from "../src/LocalSkills.ts";
import * as Machines from "../src/Machines.ts";
import * as SkillSources from "../src/SkillSources.ts";
import * as TestServer from "./TestServer.ts";

// SAFETY: test fixtures, valid slugs.
const sid = (id: string) => id as Skill.SkillSourceId;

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

/** The test clock's "now": far from the database's own clock, so every threshold is the worker's. */
const now = Date.UTC(2030, 5, 1);
const ago = (duration: Duration.Input) => DateTime.toDateUtc(DateTime.makeUnsafe(now - Duration.toMillis(duration)));
const ahead = (duration: Duration.Input) => DateTime.toDateUtc(DateTime.makeUnsafe(now + Duration.toMillis(duration)));

const left = (rows: ReadonlyArray<{ readonly id: string }>) => rows.map((row) => row.id);

const newMachine = (name: string) => Machine.MachineChoice.cases.New.make({ name });

const keysOf = (sql: SqlClient.SqlClient) =>
  Effect.map(sql<{ key: string }>`SELECT key FROM mcp_contexts ORDER BY key`, (rows) => rows.map((row) => row.key));

const seedContext = (sql: SqlClient.SqlClient, key: string, userId: Session.UserId) =>
  sql`INSERT INTO mcp_contexts (key, user_id, context) VALUES (${key}, ${userId}, '{}'::jsonb)`;

describe("Cleanup", () => {
  it.layer(TestServer.layerServices)((it) => {
    it.effect("removes expired flows, spent approvals, old events and audit entries, keeping what is still live", () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(now);
        const sql = yield* SqlClient.SqlClient;
        const machines = yield* Machines.Machines;
        const userId = yield* TestServer.seedUser("rows", {
          organization: { id: "org-rows", name: "Rows", role: "owner" },
        });
        // SAFETY: the organization inserted above.
        const organizationId = "org-rows" as Session.OrganizationId;
        const machine = yield* machines.create(userId, "laptop", organizationId);
        yield* sql`
          INSERT INTO resources (organization_id, id, kind, name, spec) VALUES ('org-rows', 'srv', 'McpServer', 'Server', '{}')
        `;
        yield* sql`
          INSERT INTO upstream_credentials (id, organization_id, owner, name, kind, sealed)
          VALUES ('cred', 'org-rows', 'Org', 'Shared', 'none', '\\x00')
        `;
        const flow = (state: string, expiresAt: Date) => sql`
          INSERT INTO upstream_oauth_flows (state, credential_id, user_id, sealed, expires_at)
          VALUES (${state}, 'cred', ${userId}, '\\x00', ${expiresAt})
        `;
        yield* flow("expired", ago("1 second"));
        yield* flow("live", ahead("10 minutes"));
        const approval = (id: string, status: string, createdAt: Date, decidedAt: Date | null, expiresAt: Date) => sql`
          INSERT INTO tool_approvals
            (id, organization_id, user_id, machine_id, resource_id, tool, status, created_at, decided_at, expires_at,
             arguments_hash)
          VALUES (${id}, 'org-rows', ${userId}, ${machine.id}, 'srv', 'echo', ${status}, ${createdAt}, ${decidedAt},
                  ${expiresAt}, ${id})
        `;
        // used and denied a day ago go; used an hour ago stays, so the Approvals page still shows it for a while
        yield* approval("used-old", "used", ago("2 days"), ago("25 hours"), ahead("1 hour"));
        yield* approval("denied-old", "denied", ago("2 days"), ago("25 hours"), ahead("1 hour"));
        yield* approval("used-recent", "used", ago("2 hours"), ago("1 hour"), ago("1 hour"));
        // expired unused a day ago goes; pending and approved ones still in their window stay
        yield* approval("expired-old", "pending", ago("2 days"), null, ago("25 hours"));
        yield* approval("pending", "pending", ago("1 minute"), null, ahead("14 minutes"));
        yield* approval("approved", "approved", ago("2 minutes"), ago("1 minute"), ahead("14 minutes"));
        const event = (createdAt: Date) =>
          sql`INSERT INTO bus_events (payload, created_at) VALUES ('{}', ${createdAt})`;
        yield* event(ago(Duration.sum(EventBus.logRetention, Duration.minutes(1))));
        yield* event(ago("1 minute"));
        const call = (createdAt: Date) => sql`
          INSERT INTO tool_calls (organization_id, user_id, machine_id, resource_id, tool, outcome, duration_ms, created_at)
          VALUES ('org-rows', ${userId}, ${machine.id}, 'srv', 'echo', 'ok', 1, ${createdAt})
        `;
        yield* call(ago("91 days"));
        yield* call(ago("89 days"));
        yield* call(ago("6 days"));

        const cleanup = yield* Cleanup.make({ ...Cleanup.defaults, auditRetention: Duration.days(90) });
        const report = yield* cleanup.runOnce;
        expect(report).toMatchObject({ oauthFlows: 1, approvals: 3, busEvents: 1, auditEntries: 1 });
        expect(left(yield* sql<{ id: string }>`SELECT state AS id FROM upstream_oauth_flows`)).toEqual(["live"]);
        expect(left(yield* sql<{ id: string }>`SELECT id FROM tool_approvals ORDER BY id`)).toEqual([
          "approved",
          "pending",
          "used-recent",
        ]);
        expect(yield* sql`SELECT id FROM bus_events`).toHaveLength(1);
        expect(yield* sql`SELECT id FROM tool_calls`).toHaveLength(2);

        // a shorter audit retention takes more; a second round finds nothing else
        const strict = yield* Cleanup.make({ ...Cleanup.defaults, auditRetention: Duration.days(7) });
        expect(yield* strict.runOnce).toMatchObject({ oauthFlows: 0, approvals: 0, busEvents: 0, auditEntries: 1 });
        expect(yield* sql`SELECT id FROM tool_calls`).toHaveLength(1);
      }),
    );

    it.effect("removes the rules, personal resources and machines of people who left, keeping members'", () =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const machines = yield* Machines.Machines;
        const tokens = yield* ApiTokens.ApiTokens;
        const organization = { id: "org-left", name: "Left", role: "owner" } as const;
        const stays = yield* TestServer.seedUser("left-stays", { organization });
        const leaves = yield* TestServer.seedUser("left-leaves", { organization: { ...organization, role: "member" } });
        for (const [id, owner] of [
          ["kept", stays],
          ["gone", leaves],
        ] as const) {
          yield* sql`
            INSERT INTO resources (organization_id, id, kind, name, spec, owner_user_id)
            VALUES ('org-left', ${id}, 'Instructions', ${id}, '{}', ${owner})
          `;
          yield* sql`
            INSERT INTO rules (id, organization_id, owner, user_id, conditions, action, mode)
            VALUES (${`rul_${id}`}, 'org-left', 'User', ${owner}, '{}'::jsonb, 'add', 'default')
          `;
          yield* sql`
            INSERT INTO rule_targets (organization_id, rule_id, position, tag) VALUES ('org-left', ${`rul_${id}`}, 0, 'work')
          `;
        }
        const token = (userId: Session.UserId, machine: string) =>
          tokens.create(
            userId,
            {
              name: "agent",
              machine: Machine.MachineChoice.cases.New.make({ name: machine }),
              access: "read",
              toolLoading: "native",
            },
            Session.OrganizationId.make("org-left"),
          );
        const kept = yield* token(stays, "stays-laptop");
        const gone = yield* token(leaves, "leaves-laptop");
        yield* sql`DELETE FROM members WHERE organization_id = 'org-left' AND user_id = ${leaves}`;

        const cleanup = yield* Cleanup.make(Cleanup.defaults);
        expect(yield* cleanup.runOnce).toMatchObject({ departed: 3 });
        expect((yield* machines.list(leaves)).length).toBe(0);
        expect(yield* tokens.authenticate(gone.secret)).toEqual(Option.none());
        expect(Option.isSome(yield* tokens.authenticate(kept.secret))).toBe(true);
        expect(
          left(
            yield* sql<{
              id: string;
            }>`SELECT id FROM resources WHERE organization_id = 'org-left' AND deleted_at IS NULL`,
          ),
        ).toEqual(["kept"]);
        expect(
          left(
            yield* sql<{ id: string }>`SELECT id FROM rules WHERE organization_id = 'org-left' AND deleted_at IS NULL`,
          ),
        ).toEqual(["rul_kept"]);
      }),
    );

    it.effect("forgets the contexts of revoked tokens, deleted machines and lapsed OAuth grants", () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(now);
        const sql = yield* SqlClient.SqlClient;
        const machines = yield* Machines.Machines;
        const tokens = yield* ApiTokens.ApiTokens;
        const userId = yield* TestServer.seedUser("ctx", {
          organization: { id: "org-ctx", name: "Ctx", role: "owner" },
        });
        // SAFETY: the organization inserted above.
        const organizationId = "org-ctx" as Session.OrganizationId;
        const kept = yield* tokens.create(userId, { name: "kept", machine: newMachine("desk") }, organizationId);
        const revoked = yield* tokens.create(userId, { name: "revoked", machine: newMachine("old") }, organizationId);
        const doomed = yield* machines.create(userId, "doomed", organizationId);
        const onDoomed = yield* tokens.create(
          userId,
          { name: "doomed", machine: Machine.MachineChoice.cases.Existing.make({ machineId: doomed.id }) },
          organizationId,
        );
        const keptKey = ContextKeys.tokenKey(kept.token.id);
        const revokedKey = ContextKeys.tokenKey(revoked.token.id);
        const doomedTokenKey = ContextKeys.tokenKey(onDoomed.token.id);
        const doomedOAuthKey = ContextKeys.oauthKey(userId, "harness", doomed.id);
        for (const key of [keptKey, ContextKeys.withSession(keptKey, "a"), revokedKey]) {
          yield* seedContext(sql, key, userId);
        }
        yield* seedContext(sql, ContextKeys.withSession(revokedKey, "b"), userId);
        yield* seedContext(sql, doomedTokenKey, userId);
        yield* seedContext(sql, ContextKeys.withSession(doomedOAuthKey, "s"), userId);

        // revoking and deleting forget at once, every session's context
        yield* tokens.revoke(userId, revoked.token.id);
        expect(yield* keysOf(sql)).toEqual(
          [keptKey, ContextKeys.withSession(keptKey, "a"), doomedTokenKey, ContextKeys.withSession(doomedOAuthKey, "s")]
            .slice()
            .sort(),
        );
        yield* machines.remove(userId, doomed.id);
        expect(yield* keysOf(sql)).toEqual([keptKey, ContextKeys.withSession(keptKey, "a")].slice().sort());

        // OAuth grants: a live access token, or a live refresh token, keeps the context; neither forgets it
        const desk =
          (yield* machines.list(userId)).find((found) => found.name === "desk") ?? (yield* Effect.die("desk"));
        yield* sql`INSERT INTO oauth_clients (id, client_id, redirect_uris) VALUES ('cc', 'harness', '[]'::jsonb)`;
        const grant = (clientId: string) => ContextKeys.oauthKey(userId, clientId, desk.id);
        yield* sql`INSERT INTO oauth_clients (id, client_id, redirect_uris) VALUES ('cr', 'refreshing', '[]'::jsonb)`;
        yield* sql`INSERT INTO oauth_clients (id, client_id, redirect_uris) VALUES ('cl', 'lapsed', '[]'::jsonb)`;
        yield* sql`
          INSERT INTO oauth_access_tokens (id, token, client_id, user_id, reference_id, scopes, created_at, expires_at)
          VALUES ('at-live', 'at-live', 'harness', ${userId}, ${desk.id}, '[]'::jsonb, now(), now() + interval '1 hour'),
                 ('at-lapsed', 'at-lapsed', 'lapsed', ${userId}, ${desk.id}, '[]'::jsonb, now(), now() - interval '1 hour'),
                 ('at-old', 'at-old', 'refreshing', ${userId}, ${desk.id}, '[]'::jsonb, now(), now() - interval '1 hour')
        `;
        yield* sql`
          INSERT INTO oauth_refresh_tokens (id, token, client_id, user_id, reference_id, scopes, created_at, expires_at)
          VALUES ('rt', 'rt', 'refreshing', ${userId}, ${desk.id}, '[]'::jsonb, now(), now() + interval '30 days')
        `;
        for (const clientId of ["harness", "refreshing", "lapsed", "unknown"]) {
          yield* seedContext(sql, grant(clientId), userId);
        }

        const cleanup = yield* Cleanup.make(Cleanup.defaults);
        expect((yield* cleanup.runOnce)?.contexts).toBe(2);
        expect(yield* keysOf(sql)).toEqual(
          [keptKey, ContextKeys.withSession(keptKey, "a"), grant("harness"), grant("refreshing")].slice().sort(),
        );
      }),
    );

    it.effect("sweeps blobs no skill version references once their grace period is over", () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(now);
        const sql = yield* SqlClient.SqlClient;
        const blobs = yield* BlobStore.BlobStore;
        const local = yield* LocalSkills.LocalSkills;
        yield* TestServer.seedUser("blobs", { organization: { id: "org-blobs", name: "Blobs", role: "owner" } });
        // SAFETY: the organization inserted above.
        const organizationId = "org-blobs" as Session.OrganizationId;
        const source = yield* local.createSource(organizationId, { id: sid("kept"), name: "Kept" });
        const { skill } = yield* templated(organizationId, { id: "u-blobs", name: "Blobs" }, source.id, {
          name: "notes",
          description: "Takes notes",
        });
        const encoder = new TextEncoder();
        const orphan = yield* blobs.put(encoder.encode("nobody needs me"));
        const fresh = yield* blobs.put(encoder.encode("about to be referenced"));
        // Every blob was stored long ago but the fresh one, which a writer has just put.
        yield* sql`UPDATE blobs SET created_at = ${ago("30 days")}`;
        yield* sql`UPDATE blobs SET created_at = ${ago("1 hour")} WHERE hash = ${fresh}`;

        const cleanup = yield* Cleanup.make(Cleanup.defaults);
        expect((yield* cleanup.runOnce)?.blobs).toBe(1);
        expect(yield* blobs.get(orphan)).toEqual(Option.none());
        expect(Option.isSome(yield* blobs.get(fresh))).toBe(true);
        // what the skill version references survives: its manifest and every file
        const [version] = yield* sql<{ manifest_hash: string }>`
          SELECT manifest_hash FROM skill_versions WHERE organization_id = 'org-blobs'
        `;
        expect(version?.manifest_hash).toBeDefined();
        const manifestHash = yield* Schema.decodeUnknownEffect(BlobStore.BlobHash)(version?.manifest_hash);
        expect(Option.isSome(yield* blobs.get(manifestHash))).toBe(true);
        expect(skill.files.length).toBeGreaterThan(0);

        // a put of the orphan's bytes again, now, is safe from the next sweep
        yield* blobs.put(encoder.encode("nobody needs me"));
        expect((yield* cleanup.runOnce)?.blobs).toBe(0);
        expect(Option.isSome(yield* blobs.get(orphan))).toBe(true);

        // a manifest that cannot be read stops the sweep: no blob is removed, the other steps still commit
        yield* sql`UPDATE blobs SET created_at = ${ago("30 days")}`;
        yield* blobs.remove(manifestHash);
        yield* sql`INSERT INTO bus_events (payload, created_at) VALUES ('{}', ${ago("2 hours")})`;
        const aborted = yield* cleanup.runOnce;
        expect(aborted).toMatchObject({ blobs: 0, busEvents: 1 });
        expect(aborted?.sweepFailure).toContain(manifestHash);
        expect(Option.isSome(yield* blobs.get(orphan))).toBe(true);
      }),
    );
  });
});
