import type * as Session from "@agx-hub/domain/Session";
import type * as Team from "@agx-hub/domain/Team";
import * as HubApi from "@agx-hub/domain/HubApi";
import * as Bundle from "@agx-hub/domain/Bundle";
import * as Client from "@agx-hub/domain/Client";
import * as Organization from "@agx-hub/domain/Organization";
import * as Resource from "@agx-hub/domain/Resource";
import * as Rule from "@agx-hub/domain/Rule";
import { describe, expect, it } from "@effect/vitest";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import type * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as HttpApiClient from "effect/http-api/HttpApiClient";
import * as Configuration from "../src/Configuration.ts";
import * as Clients from "../src/Clients.ts";
import * as Organizations from "../src/Organizations.ts";
import * as TestServer from "./TestServer.ts";

/** The API as the holder of a browser session's `cookie`. */
const clientWith = (cookie: string) =>
  HttpApiClient.make(HubApi.HubApi, {
    transformClient: HttpClient.mapRequest(HttpClientRequest.setHeader("cookie", cookie)),
  });

/** The API as `userId`, signed in with a browser session. */
const clientAs = (userId: Session.UserId) => Effect.flatMap(TestServer.signIn(userId), clientWith);

/** The origin `AuthConfigTest` trusts; Better Auth refuses state-changing requests from any other. */
const origin = "http://localhost:4380";

/** Posts `body` to `path` of the server, as a browser with the session `cookie` would; answers the status. */
const postAs = (cookie: string, path: string, body: Schema.JsonObject) =>
  Effect.gen(function* () {
    const url = yield* TestServer.url;
    const client = yield* HttpClient.HttpClient;
    const response = yield* client.execute(
      HttpClientRequest.post(`${url}${path}`).pipe(
        HttpClientRequest.setHeaders({ origin, cookie }),
        HttpClientRequest.bodyJsonUnsafe(body),
      ),
    );
    return response.status;
  }).pipe(Effect.provide(FetchHttpClient.layer));

const membershipOf = (userId: Session.UserId) =>
  Effect.flatMap(Organizations.Organizations, (organizations) =>
    organizations.membership(userId).pipe(Effect.flatMap(Effect.fromOption), Effect.orDie),
  );

const memberIdOf = (organizationId: string, userId: string) =>
  // SAFETY: `TestServer.seedUser` gives memberships this ID.
  `${userId}-${organizationId}` as Organization.MemberId;

describe("organization members", () => {
  it.layer(TestServer.layer)((it) => {
    it.effect("answers none of Better Auth's own organization and team routes", () =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const org = { id: "org-raw", name: "Raw", role: "owner" as const };
        const owner = yield* TestServer.seedUser("raw-owner", { organization: org });
        const admin = yield* TestServer.seedUser("raw-admin", { organization: { ...org, role: "admin" } });
        const member = yield* TestServer.seedUser("raw-member", { organization: { ...org, role: "member" } });
        const organizationId = org.id;
        yield* sql`
          INSERT INTO teams (id, name, organization_id, member_count, created_at, updated_at)
          VALUES ('team-raw', 'Platform', ${organizationId}, 0, now(), now())
        `;
        const [ownerCookie, adminCookie, memberCookie] = yield* Effect.all([
          TestServer.signIn(owner),
          TestServer.signIn(admin),
          TestServer.signIn(member),
        ]);

        const refused = [
          yield* postAs(ownerCookie, "/api/auth/organization/delete", { organizationId }),
          yield* postAs(ownerCookie, "/api/auth//organization/delete", { organizationId }),
          yield* postAs(adminCookie, "/api/auth/organization/update", { organizationId, data: { name: "Renamed" } }),
          yield* postAs(memberCookie, "/api/auth/organization/leave", { organizationId }),
          yield* postAs(ownerCookie, "/api/auth/organization/create-team", { organizationId, name: "Raw team" }),
          yield* postAs(ownerCookie, "/api/auth/organization/update-team", {
            teamId: "team-raw",
            data: { name: "Renamed", organizationId },
          }),
          yield* postAs(ownerCookie, "/api/auth/organization/remove-team", { teamId: "team-raw", organizationId }),
        ];
        expect(refused).toEqual(refused.map(() => 404));
        expect(yield* sql`SELECT name FROM organizations WHERE id = ${organizationId}`).toEqual([{ name: "Raw" }]);
        expect(yield* sql`SELECT name FROM teams WHERE id = 'team-raw'`).toEqual([{ name: "Platform" }]);
        const asOwner = yield* clientWith(ownerCookie);
        expect((yield* asOwner.organization.members()).map((found) => found.user.id)).toEqual([owner, admin, member]);

        // agx hub's API still makes its changes through Better Auth
        const team = yield* asOwner.teams.create({ payload: { name: "Made here" } });
        yield* asOwner.teams.addMember({ params: { teamId: team.id }, payload: { userId: member } });
        const invited = yield* asOwner.invitations.create({
          payload: { email: "raw-new@example.com", role: "member" },
        });
        expect(invited.email).toBe("raw-new@example.com");
      }),
    );

    it.effect("only managers change roles, of members of their own organization", () =>
      Effect.gen(function* () {
        const org = { id: "org-roles", name: "Roles", role: "owner" as const };
        const owner = yield* TestServer.seedUser("roles-owner", { organization: org });
        const member = yield* TestServer.seedUser("roles-member", { organization: { ...org, role: "member" } });
        const outsider = yield* TestServer.seedUser("roles-outsider", {
          organization: { id: "org-roles-x", name: "Elsewhere", role: "owner" },
        });
        const asOwner = yield* clientAs(owner);
        const asMember = yield* clientAs(member);

        const forbidden = yield* asMember.organization
          .updateMember({ params: { memberId: memberIdOf(org.id, owner) }, payload: { role: "member" } })
          .pipe(Effect.flip);
        expect(forbidden._tag).toBe("Forbidden");
        const elsewhere = yield* asOwner.organization
          .updateMember({ params: { memberId: memberIdOf("org-roles-x", outsider) }, payload: { role: "member" } })
          .pipe(Effect.flip);
        expect(elsewhere).toEqual(new Organization.MemberNotFound({ memberId: memberIdOf("org-roles-x", outsider) }));

        const promoted = yield* asOwner.organization.updateMember({
          params: { memberId: memberIdOf(org.id, member) },
          payload: { role: "admin" },
        });
        expect(promoted).toMatchObject({ role: "admin", user: { id: member } });

        // Better Auth's own refusals come back as invalid requests, with its description
        const lastOwner = yield* asOwner.organization
          .updateMember({ params: { memberId: memberIdOf(org.id, owner) }, payload: { role: "admin" } })
          .pipe(Effect.flip);
        expect(lastOwner._tag).toBe("InvalidRequest");
      }),
    );

    it.effect("removes a member with their rules, team memberships, clients and credentials", () =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const configuration = yield* Configuration.Configuration;
        const clients = yield* Clients.Clients;
        const org = { id: "org-leave", name: "Leave", role: "owner" as const };
        const owner = yield* TestServer.seedUser("leave-owner", { organization: org });
        const member = yield* TestServer.seedUser("leave-member", { organization: { ...org, role: "member" } });
        const stays = yield* TestServer.seedUser("leave-stays", { organization: { ...org, role: "member" } });
        const ownerMembership = yield* membershipOf(owner);
        const memberMembership = yield* membershipOf(member);
        yield* TestServer.createResource(
          ownerMembership.id,
          {
            // SAFETY: test fixture; a valid slug.
            id: "notes" as Resource.ResourceId,
            name: "Notes",
            description: "",
            spec: Resource.ResourceSpec.cases.Instructions.make({ content: "x", order: 500 }),
          },
          null,
        );
        // SAFETY: test fixture; a valid slug.
        const target = Bundle.Item.cases.Resource.make({ resourceId: "notes" as Resource.ResourceId });
        const laptop = yield* clients.create(member, { name: "laptop" }, memberMembership.id);
        const harness = yield* TestServer.createToken(
          member,
          {
            name: "agent",
            client: Client.ClientChoice.cases.Existing.make({ clientId: laptop.id }),
            manage: false,
            toolLoading: "native",
          },
          memberMembership.id,
        );
        yield* sql`INSERT INTO oauth_clients (id, client_id, redirect_uris) VALUES ('c-leave', 'leave', '[]'::jsonb)`;
        yield* sql`
          INSERT INTO oauth_access_tokens (id, token, client_id, user_id, reference_id, scopes, created_at, expires_at)
          VALUES ('at-leave', 'at-leave', 'leave', ${member}, ${laptop.id}, '[]'::jsonb, now(), now() + interval '1 hour')
        `;
        yield* sql`
          INSERT INTO oauth_refresh_tokens (id, token, client_id, user_id, reference_id, scopes, created_at, expires_at)
          VALUES ('rt-leave', 'rt-leave', 'leave', ${member}, ${laptop.id}, '[]'::jsonb, now(), now() + interval '30 days')
        `;
        yield* configuration.createRule(memberMembership, member, {
          name: "Member laptop rule",
          owner: Rule.Owner.cases.User.make({}),
          when: { signals: [`client:${laptop.name}`] },
          on: [target],
          mode: "default",
        });
        const kept = yield* configuration.createRule(ownerMembership, owner, {
          name: "Stays rule",
          owner: Rule.Owner.cases.User.make({}),
          on: [target],
          mode: "default",
          userId: stays,
        });
        yield* configuration.createRule(ownerMembership, owner, {
          name: "Member rule",
          owner: Rule.Owner.cases.User.make({}),
          on: [target],
          mode: "default",
          userId: member,
        });
        yield* sql`
          INSERT INTO teams (id, name, organization_id, member_count, created_at, updated_at)
          VALUES ('team-leave', 'Platform', ${org.id}, 2, now(), now())
        `;
        yield* sql`
          INSERT INTO team_members (id, team_id, user_id, created_at)
          VALUES ('tm-leave-1', 'team-leave', ${member}, now()), ('tm-leave-2', 'team-leave', ${stays}, now())
        `;

        const asOwner = yield* clientAs(owner);
        const asStays = yield* clientAs(stays);
        // SAFETY: test fixture; no member has this ID.
        const nobody = "nobody" as Organization.MemberId;
        expect(
          (yield* asStays.organization
            .removeMember({ params: { memberId: memberIdOf(org.id, member) } })
            .pipe(Effect.flip))._tag,
        ).toBe("Forbidden");
        expect(
          (yield* asOwner.organization.removeMember({ params: { memberId: nobody } }).pipe(Effect.flip))._tag,
        ).toBe("MemberNotFound");
        // the only owner cannot leave
        expect(
          (yield* asOwner.organization
            .removeMember({ params: { memberId: memberIdOf(org.id, owner) } })
            .pipe(Effect.flip))._tag,
        ).toBe("InvalidRequest");

        yield* asOwner.organization.removeMember({ params: { memberId: memberIdOf(org.id, member) } });
        expect((yield* asOwner.organization.members()).map((found) => found.user.id)).toEqual([owner, stays]);
        const rules = yield* sql<{ user_id: string | null }>`
          SELECT user_id FROM rules WHERE organization_id = ${org.id}
        `;
        expect(rules).toEqual([{ user_id: stays }]);
        expect((yield* asOwner.rules.people()).map((rule) => rule.id)).toEqual([kept.id]);
        const teamMembers = yield* sql<{ userId: string }>`
          SELECT user_id FROM team_members WHERE team_id = 'team-leave'
        `;
        expect(teamMembers).toEqual([{ user_id: stays }]);
        // their clients there go with every credential bound to them, so none comes back should they be invited again
        expect(yield* clients.list(member)).toEqual([]);
        expect(yield* sql`SELECT id FROM oauth_access_tokens WHERE user_id = ${member}`).toEqual([]);
        expect(yield* sql`SELECT id FROM oauth_refresh_tokens WHERE user_id = ${member}`).toEqual([]);
        yield* sql`
          INSERT INTO members (id, organization_id, user_id, role, created_at)
          VALUES (${memberIdOf(org.id, member)}, ${org.id}, ${member}, 'member', now())
        `;
        expect(yield* (yield* Clients.Clients).authenticate(harness.secret)).toEqual(Option.none());
      }),
    );

    it.effect("renames the organization, for owners and admins, keeping its slug", () =>
      Effect.gen(function* () {
        const org = { id: "org-rename", name: "Rename", role: "owner" as const };
        const owner = yield* TestServer.seedUser("rename-owner", { organization: org });
        const admin = yield* TestServer.seedUser("rename-admin", { organization: { ...org, role: "admin" } });
        const member = yield* TestServer.seedUser("rename-member", { organization: { ...org, role: "member" } });
        const asOwner = yield* clientAs(owner);
        const asAdmin = yield* clientAs(admin);
        const asMember = yield* clientAs(member);

        expect(yield* asMember.organization.settings()).toMatchObject({
          id: org.id,
          name: "Rename",
          slug: org.id,
          signIn: { passkey: true },
          auditRetentionDays: 90,
        });
        expect((yield* asMember.organization.update({ payload: { name: "Mine now" } }).pipe(Effect.flip))._tag).toBe(
          "Forbidden",
        );
        const renamed = yield* asAdmin.organization.update({ payload: { name: "Renamed" } });
        expect(renamed).toMatchObject({ name: "Renamed", slug: org.id });
        expect((yield* asMember.session.me()).organization).toMatchObject({ name: "Renamed", slug: org.id });
        expect((yield* asOwner.audit.list({ query: {} })).map((entry) => entry.tool)).toContain("rename_organization");
      }),
    );

    it.effect("renames a team, for owners and admins", () =>
      Effect.gen(function* () {
        const org = { id: "org-team-rename", name: "Team rename", role: "admin" as const };
        const admin = yield* TestServer.seedUser("team-rename-admin", { organization: org });
        const member = yield* TestServer.seedUser("team-rename-member", { organization: { ...org, role: "member" } });
        const asAdmin = yield* clientAs(admin);
        const asMember = yield* clientAs(member);
        const team = yield* asAdmin.teams.create({ payload: { name: "Platfrom" } });

        expect(
          (yield* asMember.teams.update({ params: { teamId: team.id }, payload: { name: "Mine" } }).pipe(Effect.flip))
            ._tag,
        ).toBe("Forbidden");
        const renamed = yield* asAdmin.teams.update({ params: { teamId: team.id }, payload: { name: "Platform" } });
        expect(renamed).toMatchObject({ id: team.id, name: "Platform" });
        // SAFETY: test fixture; no team has this ID.
        const nobody = "nobody" as Team.TeamId;
        expect(
          (yield* asAdmin.teams.update({ params: { teamId: nobody }, payload: { name: "X" } }).pipe(Effect.flip))._tag,
        ).toBe("TeamNotFound");
      }),
    );

    it.effect("resends a pending invitation with a new expiry, for managers", () =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const org = { id: "org-resend", name: "Resend", role: "owner" as const };
        const owner = yield* TestServer.seedUser("resend-owner", { organization: org });
        const member = yield* TestServer.seedUser("resend-member", { organization: { ...org, role: "member" } });
        const asOwner = yield* clientAs(owner);
        const asMember = yield* clientAs(member);

        const invited = yield* asOwner.invitations.create({ payload: { email: "new@example.com", role: "member" } });
        yield* sql`UPDATE invitations SET expires_at = now() + interval '1 hour' WHERE id = ${invited.id}`;
        const resent = yield* asOwner.invitations.resend({ params: { invitationId: invited.id } });
        expect(resent).toMatchObject({ id: invited.id, email: "new@example.com", role: "member" });
        expect(DateTime.toEpochMillis(resent.expiresAt)).toBeGreaterThan(
          DateTime.toEpochMillis(DateTime.add(DateTime.nowUnsafe(), { days: 6 })),
        );

        expect(
          (yield* asMember.invitations.resend({ params: { invitationId: invited.id } }).pipe(Effect.flip))._tag,
        ).toBe("Forbidden");
        yield* asOwner.invitations.cancel({ params: { invitationId: invited.id } });
        expect(
          (yield* asOwner.invitations.resend({ params: { invitationId: invited.id } }).pipe(Effect.flip))._tag,
        ).toBe("InvitationNotFound");
      }),
    );

    it.effect("lists another member's clients for managers only", () =>
      Effect.gen(function* () {
        const clients = yield* Clients.Clients;
        const org = { id: "org-clients", name: "Clients", role: "owner" as const };
        const owner = yield* TestServer.seedUser("clients-owner", { organization: org });
        const member = yield* TestServer.seedUser("clients-member", { organization: { ...org, role: "member" } });
        const outsider = yield* TestServer.seedUser("clients-outsider", {
          organization: { id: "org-clients-x", name: "Elsewhere", role: "member" },
        });
        const loner = yield* TestServer.seedUser("clients-loner", {
          organization: { id: "org-clients-left", name: "Left", role: "member" },
        });
        yield* clients.create(member, { name: "member-laptop" }, (yield* membershipOf(member)).id);
        yield* clients.create(loner, { name: "loner-laptop" }, (yield* membershipOf(loner)).id);
        const sql = yield* SqlClient.SqlClient;
        yield* sql`DELETE FROM members WHERE user_id = ${loner}`;
        const asOwner = yield* clientAs(owner);
        const asMember = yield* clientAs(member);
        const asLoner = yield* clientAs(loner);

        expect((yield* asOwner.clients.list({ query: { userId: member } })).map((found) => found.name)).toEqual([
          "member-laptop",
        ]);
        expect((yield* asMember.clients.list({ query: {} })).map((found) => found.name)).toEqual(["member-laptop"]);
        expect((yield* asMember.clients.list({ query: { userId: owner } }).pipe(Effect.flip))._tag).toBe("Forbidden");
        expect((yield* asOwner.clients.list({ query: { userId: outsider } }).pipe(Effect.flip))._tag).toBe(
          "MemberNotFound",
        );
        // after leaving their organization, one's own clients still list
        expect((yield* asLoner.clients.list({ query: { userId: loner } })).map((found) => found.name)).toEqual([
          "loner-laptop",
        ]);
        expect((yield* asLoner.clients.list({ query: { userId: member } }).pipe(Effect.flip))._tag).toBe(
          "NoOrganization",
        );
      }),
    );
  });
});
