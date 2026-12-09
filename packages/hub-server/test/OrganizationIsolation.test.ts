import * as HubApi from "@agx-hub/domain/HubApi";
import * as Bundle from "@agx-hub/domain/Bundle";
import * as Credential from "@agx-hub/domain/Credential";
import * as Resource from "@agx-hub/domain/Resource";
import * as Rule from "@agx-hub/domain/Rule";
import * as Skill from "@agx-hub/domain/Skill";
import type * as Session from "@agx-hub/domain/Session";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as HttpApiClient from "effect/http-api/HttpApiClient";
import * as Configuration from "../src/Configuration.ts";
import * as LocalSkills from "../src/LocalSkills.ts";
import * as Organizations from "../src/Organizations.ts";
import * as UpstreamCredentials from "../src/UpstreamCredentials.ts";
import type * as MemberAccess from "../src/MemberAccess.ts";
import * as TestServer from "./TestServer.ts";

/** The origin `AuthConfig.layerTest` trusts; Better Auth refuses state-changing requests from any other. */
const origin = "http://localhost:4380";

/** The API as `userId`, signed in with a browser session, and that session's cookie. */
const signedIn = (userId: Session.UserId) =>
  Effect.gen(function* () {
    const cookie = yield* TestServer.signIn(userId);
    const api = yield* HttpApiClient.make(HubApi.HubApi, {
      transformClient: HttpClient.mapRequest(HttpClientRequest.setHeader("cookie", cookie)),
    });
    return { api, cookie };
  });

const memberOf = (userId: Session.UserId) =>
  Effect.flatMap(Organizations.Organizations, (organizations) =>
    organizations.membership(userId).pipe(
      Effect.flatMap(Effect.fromOption),
      Effect.orDie,
      Effect.map((membership): MemberAccess.Member => ({ userId, membership })),
    ),
  );

/** The tag of the error `effect` fails with. */
const tagOf = <A, E extends { readonly _tag: string }, R>(effect: Effect.Effect<A, E, R>) =>
  effect.pipe(
    Effect.flip,
    Effect.map((error) => error._tag),
  );

describe("organization isolation over the API", () => {
  it.layer(TestServer.layer)((it) => {
    it.effect("keeps an owner of one organization out of another's rules, credentials and skill sources", () =>
      Effect.gen(function* () {
        const configuration = yield* Configuration.Configuration;
        const credentials = yield* UpstreamCredentials.UpstreamCredentials;
        const alice = yield* TestServer.seedUser("iso-alice", {
          organization: { id: "org-iso-a", name: "Alpha", role: "owner" },
        });
        const bob = yield* TestServer.seedUser("iso-bob", {
          organization: { id: "org-iso-b", name: "Beta", role: "owner" },
        });
        const bobs = yield* memberOf(bob);
        const resourceId = Resource.ResourceId.make("notes");
        yield* TestServer.createResource(
          bobs.membership.id,
          {
            id: resourceId,
            name: "Notes",
            description: "",
            spec: Resource.ResourceSpec.cases.Prompt.make({ arguments: [], template: "Take notes" }),
          },
          null,
        );
        const rule = yield* configuration.createRule(bobs.membership, bob, {
          owner: Rule.Owner.cases.Org.make({}),
          action: "add",
          targets: [Bundle.Item.cases.Resource.make({ resourceId })],
          mode: "default",
        });
        const credential = yield* credentials.create(bobs, {
          name: "Beta bot",
          owner: Credential.SharedOwner.cases.Org.make({}),
          secret: Credential.SecretInput.cases.Bearer.make({ token: "beta-secret" }),
        });
        const asBob = (yield* signedIn(bob)).api;
        const sourceId = Skill.SkillSourceId.make("beta-skills");
        yield* (yield* LocalSkills.LocalSkills).createSource(bobs.membership.id, { id: sourceId, name: "Beta skills" });

        const asAlice = (yield* signedIn(alice)).api;
        const ruleId = { params: { ruleId: rule.id } };
        expect((yield* asAlice.rules.list()).map((found) => found.id)).not.toContain(rule.id);
        expect(yield* tagOf(asAlice.rules.delete(ruleId))).toBe("RuleNotFound");
        expect(yield* tagOf(asAlice.rules.edit({ ...ruleId, payload: { removeTargets: rule.targets } }))).toBe(
          "RuleNotFound",
        );
        expect(
          yield* tagOf(
            asAlice.rules.update({
              ...ruleId,
              payload: { owner: rule.owner, action: "remove", targets: rule.targets, mode: "default" },
            }),
          ),
        ).toBe("RuleNotFound");

        const credentialId = { params: { credentialId: credential.id } };
        expect((yield* asAlice.credentials.list()).map((found) => found.id)).not.toContain(credential.id);
        expect(
          yield* tagOf(asAlice.credentials.update({ ...credentialId, payload: { name: "Mine now", secret: null } })),
        ).toBe("CredentialNotFound");
        expect(yield* tagOf(asAlice.credentials.delete(credentialId))).toBe("CredentialNotFound");

        const source = { params: { sourceId } };
        expect((yield* asAlice.skills.list()).map((found) => found.id)).not.toContain(sourceId);
        expect(yield* tagOf(asAlice.skills.get(source))).toBe("SkillSourceNotFound");
        expect(yield* tagOf(asAlice.skills.delete(source))).toBe("SkillSourceNotFound");

        // Bob's organization still has all of it, unchanged.
        expect(yield* asBob.rules.list()).toEqual([rule]);
        expect((yield* asBob.credentials.list()).map((found) => [found.id, found.name])).toEqual([
          [credential.id, "Beta bot"],
        ]);
        expect((yield* asBob.skills.get(source)).source.id).toBe(sourceId);
      }),
    );

    it.effect("does not let a member make another organization their active one", () =>
      Effect.gen(function* () {
        yield* TestServer.seedUser("switch-owner", {
          organization: { id: "org-switch-b", name: "Elsewhere", role: "owner" },
        });
        const carol = yield* TestServer.seedUser("switch-carol", {
          organization: { id: "org-switch-a", name: "Home", role: "member" },
        });
        const { api, cookie } = yield* signedIn(carol);
        const client = yield* HttpClient.HttpClient;
        const auth = (request: HttpClientRequest.HttpClientRequest) =>
          client.execute(request.pipe(HttpClientRequest.setHeaders({ origin, cookie })));
        const switched = yield* auth(
          HttpClientRequest.post("/api/auth/organization/set-active").pipe(
            HttpClientRequest.bodyJsonUnsafe({ organizationId: "org-switch-b" }),
          ),
        );
        // Better Auth's organization routes do not answer at all
        expect(switched.status).toBe(404);
        const session = yield* Effect.flatMap(auth(HttpClientRequest.get("/api/auth/get-session")), (r) => r.json);
        expect(session).toMatchObject({ session: { activeOrganizationId: null } });
        expect((yield* api.session.me()).organization?.id).toBe("org-switch-a");
        expect(yield* api.rules.list()).toEqual([]);
      }),
    );
  });
});
