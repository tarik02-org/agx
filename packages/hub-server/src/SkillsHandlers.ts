import * as HubApi from "@agx-hub/domain/HubApi";
import * as Bundle from "@agx-hub/domain/Bundle";
import * as Rule from "@agx-hub/domain/Rule";
import * as Skill from "@agx-hub/domain/Skill";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as HttpApiBuilder from "effect/http-api/HttpApiBuilder";
import * as Configuration from "./Configuration.ts";
import * as ConfigurationHandlers from "./ConfigurationHandlers.ts";
import * as LocalSkills from "./LocalSkills.ts";
import * as SkillSources from "./SkillSources.ts";
import * as Unexpected from "./Unexpected.ts";
import * as MemberAccess from "./MemberAccess.ts";

/**
 * Skill sources: members read the organization's and their own personal ones with their skills; owners and admins
 * add, edit, check, roll back and delete any, and create, edit and fork skills of local sources, as the author of each
 * version. Members do the same with personal sources of their own (`Skill.SkillSource.ownerId`): a local source, or a
 * repository fetched with no credential or their personal one; shared credentials are the managers' to use.
 */
export const layer = HttpApiBuilder.group(HubApi.HubApi, "skills", (handlers) =>
  Effect.gen(function* () {
    const { member } = yield* ConfigurationHandlers.access;
    const sources = yield* SkillSources.SkillSources;
    const local = yield* LocalSkills.LocalSkills;
    const configuration = yield* Configuration.Configuration;
    const asViewer = Effect.map(member, ({ user, membership }) => ({
      organizationId: membership.id,
      membership,
      viewer: { userId: user.id, manager: MemberAccess.isManager(membership) } satisfies SkillSources.Viewer,
      author: { id: user.id, name: user.name } satisfies Skill.VersionAuthor,
    }));
    /** The caller, once they may read (or, with `change`, change) the source. */
    const on = (sourceId: Skill.SkillSourceId, change: boolean) =>
      Effect.tap(asViewer, (found) => sources.access(found.organizationId, sourceId, found.viewer, change));
    /** The caller, once they may read the source; reading one never needs more than seeing it. */
    const seen = (sourceId: Skill.SkillSourceId) =>
      on(sourceId, false).pipe(Effect.catchTag("Forbidden", (error) => Effect.die(error)));
    return handlers
      .handle("list", () =>
        Effect.flatMap(asViewer, ({ organizationId, viewer }) => sources.list(organizationId, viewer)).pipe(
          Unexpected.orDie,
        ),
      )
      .handle("preview", ({ payload }) =>
        Effect.flatMap(asViewer, ({ organizationId, viewer }) =>
          Effect.andThen(
            sources.mayUseCredential(organizationId, viewer, payload.credentialId),
            sources.preview(organizationId, payload, viewer.userId),
          ),
        ).pipe(Unexpected.orDie),
      )
      .handle("create", ({ payload }) =>
        Effect.flatMap(asViewer, ({ organizationId, viewer }) => sources.create(organizationId, payload, viewer)).pipe(
          Unexpected.orDie,
        ),
      )
      .handle("get", ({ params }) =>
        Effect.flatMap(seen(params.sourceId), ({ organizationId }) =>
          sources.get(organizationId, params.sourceId),
        ).pipe(Unexpected.orDie),
      )
      .handle("update", ({ params, payload }) =>
        Effect.flatMap(on(params.sourceId, true), ({ organizationId, viewer }) =>
          Effect.andThen(
            sources.mayUseCredential(organizationId, viewer, payload.credentialId ?? null),
            sources.update(organizationId, params.sourceId, payload),
          ),
        ).pipe(Unexpected.orDie),
      )
      .handle("delete", ({ params }) =>
        Effect.flatMap(on(params.sourceId, true), ({ organizationId }) =>
          sources.remove(organizationId, params.sourceId),
        ).pipe(Unexpected.orDie),
      )
      .handle("check", ({ params }) =>
        Effect.flatMap(on(params.sourceId, true), ({ organizationId }) =>
          sources.check(organizationId, params.sourceId),
        ).pipe(Unexpected.orDie),
      )
      .handle("rollback", ({ params, payload }) =>
        Effect.flatMap(on(params.sourceId, true), ({ organizationId }) =>
          sources.rollback(organizationId, params.sourceId, payload.commit),
        ).pipe(Unexpected.orDie),
      )
      .handle("contents", ({ params, query }) =>
        Effect.flatMap(seen(params.sourceId), ({ organizationId }) =>
          sources.contents(organizationId, params.sourceId, params.skillName, Option.fromUndefinedOr(query.commit)),
        ).pipe(Unexpected.orDie),
      )
      .handle("history", ({ params }) =>
        Effect.flatMap(seen(params.sourceId), ({ organizationId }) =>
          sources.history(organizationId, params.sourceId, params.skillName),
        ).pipe(Unexpected.orDie),
      )
      .handle("upstream", ({ params }) =>
        Effect.flatMap(seen(params.sourceId), ({ organizationId }) =>
          local.upstream(organizationId, params.sourceId, params.skillName),
        ).pipe(Unexpected.orDie),
      )
      .handle("validate", ({ payload }) => Effect.flatMap(member, () => local.validate(payload)).pipe(Unexpected.orDie))
      .handle("createSkill", ({ payload }) =>
        Effect.gen(function* () {
          const { organizationId, viewer, author, membership } = yield* asViewer;
          if (Skill.LocalTarget.guards.Existing(payload.target)) {
            yield* sources.access(organizationId, payload.target.sourceId, viewer, true);
          }
          const created = yield* local.createSkill(organizationId, author, payload, {
            // A new source is the writer's own, whoever writes.
            creator: viewer.userId,
            // What one writes is on for them: their own rule, joined with any of the same conditions.
            resource: (resourceId) =>
              Effect.asVoid(
                configuration.setState(membership, viewer.userId, {
                  owner: Rule.Owner.cases.User.make({}),
                  when: payload.turnOnWhen ?? {},
                  action: "add",
                  targets: [Bundle.Item.cases.Resource.make({ resourceId })],
                }),
              ).pipe(
                // The writer's own rule, on the resource just made for them: nothing in it is refused or missing.
                Effect.catchTags({
                  Forbidden: Effect.die,
                  MemberNotFound: Effect.die,
                  ResourceNotFound: Effect.die,
                  BundleNotFound: Effect.die,
                  NamedContextNotFound: Effect.die,
                  TeamNotFound: Effect.die,
                  ClientNotFound: Effect.die,
                }),
              ),
          });
          if (created.resourceId === null) {
            return yield* Effect.die("A written skill gets its resource");
          }
          const result: Skill.CreatedSkill = { ...created, resourceId: created.resourceId };
          return result;
        }).pipe(Unexpected.orDie),
      )
      .handle("save", ({ params, payload }) =>
        Effect.flatMap(on(params.sourceId, true), ({ organizationId, author }) =>
          local.save(organizationId, author, params.sourceId, params.skillName, payload),
        ).pipe(Unexpected.orDie),
      )
      .handle("restore", ({ params, payload }) =>
        Effect.flatMap(on(params.sourceId, true), ({ organizationId, author }) =>
          local.restore(organizationId, author, params.sourceId, params.skillName, payload),
        ).pipe(Unexpected.orDie),
      )
      .handle("deleteSkill", ({ params }) =>
        Effect.flatMap(on(params.sourceId, true), ({ organizationId, author }) =>
          local.remove(organizationId, author, params.sourceId, params.skillName),
        ).pipe(Unexpected.orDie),
      )
      .handle("fork", ({ params, payload }) =>
        Effect.flatMap(seen(params.sourceId), ({ organizationId, author, viewer }) =>
          Effect.andThen(
            Skill.LocalTarget.match(payload.target, {
              Existing: ({ sourceId }) => Effect.asVoid(sources.access(organizationId, sourceId, viewer, true)),
              New: () => Effect.void,
            }),
            // A member's new source is their own; a manager's the organization's, as before.
            local.fork(
              organizationId,
              author,
              params.sourceId,
              params.skillName,
              payload,
              viewer.manager ? null : viewer.userId,
            ),
          ),
        ).pipe(Unexpected.orDie),
      );
  }),
);
