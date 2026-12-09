import * as Credential from "@agx-hub/domain/Credential";
import * as Session from "@agx-hub/domain/Session";
import * as Team from "@agx-hub/domain/Team";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as CredentialStore from "./CredentialStore.ts";
import * as Organizations from "./Organizations.ts";
import * as UpstreamSignIn from "./UpstreamSignIn.ts";
import * as MemberAccess from "./MemberAccess.ts";
import { CredentialManagement } from "./CredentialManagement.ts";

type Member = MemberAccess.Member;

const forbidden = (message: string) => new Session.Forbidden({ message });
const invalid = (message: string) => new Session.InvalidRequest({ message });

export const makeCredentialManagement = Effect.fn("makeCredentialManagement")(function* () {
  const store = yield* CredentialStore.CredentialStore;
  const signIn = yield* UpstreamSignIn.UpstreamSignIn;
  const organizations = yield* Organizations.Organizations;

  const visible = Effect.fn("UpstreamCredentials.visible")(function* (member: Member, credentialId: string) {
    const found = yield* store.findById(credentialId);
    if (
      Option.isNone(found) ||
      found.value.organization_id !== member.membership.id ||
      (found.value.owner === "user" && found.value.user_id !== member.userId)
    ) {
      return yield* new Credential.CredentialNotFound({ credentialId });
    }
    return found.value;
  });

  /** Shared credentials are the managers'; personal ones their owner's. */
  const manageable = Effect.fn("UpstreamCredentials.manageable")(function* (member: Member, credentialId: string) {
    const row = yield* visible(member, credentialId);
    if (row.owner !== "user" && !MemberAccess.isManager(member.membership)) {
      return yield* forbidden("Only owners and admins change shared credentials");
    }
    return row;
  });

  const list = Effect.fn("UpstreamCredentials.list")(function* (member: Member) {
    const rows = yield* store.findVisible({ organizationId: member.membership.id, userId: member.userId });
    return rows.map(CredentialStore.toCredential);
  });

  const create = Effect.fn("UpstreamCredentials.create")(function* (
    member: Member,
    request: Credential.CreateCredential,
  ) {
    const managers = (owner: Credential.Owner) =>
      MemberAccess.isManager(member.membership)
        ? Effect.succeed(owner)
        : Effect.fail(forbidden("Only owners and admins create shared credentials"));
    const owner: Credential.Owner = yield* Credential.NewOwner.match(request.owner, {
      // A personal Git credential: bound to no server, only its owner's personal skill sources fetch with it.
      Me: () =>
        Credential.SecretInput.guards.Bearer(request.secret) || Credential.SecretInput.guards.Headers(request.secret)
          ? Effect.succeed(Credential.Owner.cases.User.make({ userId: member.userId }))
          : Effect.fail(invalid("A personal credential of your own is a token or headers")),
      Org: () => managers(Credential.Owner.cases.Org.make({})),
      Team: ({ teamId }) =>
        Effect.flatMap(managers(Credential.Owner.cases.Team.make({ teamId })), (shared) =>
          Effect.flatMap(organizations.team(member.membership.id, teamId), (team) =>
            Option.isNone(team) ? Effect.fail(new Team.TeamNotFound({ teamId })) : Effect.succeed(shared),
          ),
        ),
    });
    const write = yield* CredentialStore.describe(request.secret);
    return CredentialStore.toCredential(yield* store.insert(member.membership.id, owner, null, request.name, write));
  });

  const update = Effect.fn("UpstreamCredentials.update")(function* (
    member: Member,
    credentialId: Credential.CredentialId,
    request: Credential.UpdateCredential,
  ) {
    const row = yield* manageable(member, credentialId);
    if (request.secret === null) {
      return CredentialStore.toCredential(yield* store.rename(row.id, request.name));
    }
    if (row.owner === "user" && Credential.SecretInput.guards.OAuth(request.secret)) {
      return yield* invalid("A personal OAuth connection takes its settings from its server");
    }
    if (
      row.owner === "user" &&
      row.resource_id === null &&
      !Credential.SecretInput.guards.Bearer(request.secret) &&
      !Credential.SecretInput.guards.Headers(request.secret)
    ) {
      return yield* invalid("A personal credential of your own is a token or headers");
    }
    const write = yield* CredentialStore.describe(request.secret);
    const previous = yield* store.unseal(row);
    // An OAuth secret left empty keeps the one stored, as long as the client stays the same.
    const keepSecret =
      CredentialStore.Secret.guards.OAuth(write.secret) &&
      write.secret.clientSecret === null &&
      CredentialStore.Secret.guards.OAuth(previous) &&
      row.oauth_state?.settings.clientId === write.oauth?.settings.clientId;
    const secret =
      keepSecret && CredentialStore.Secret.guards.OAuth(write.secret) && CredentialStore.Secret.guards.OAuth(previous)
        ? { ...write.secret, clientSecret: previous.clientSecret }
        : write.secret;
    return CredentialStore.toCredential(yield* store.rewrite(row, request.name, { ...write, secret }));
  });

  const remove = Effect.fn("UpstreamCredentials.remove")(function* (
    member: Member,
    credentialId: Credential.CredentialId,
  ) {
    const row = yield* manageable(member, credentialId);
    const deleted = yield* store.deleteById(row.id);
    yield* Effect.forEach(deleted, signIn.revoke, { discard: true });
  });

  const authorize = Effect.fn("UpstreamCredentials.authorize")(function* (
    member: Member,
    credentialId: Credential.CredentialId,
    options: Credential.StartAuthorization,
  ) {
    const row = yield* manageable(member, credentialId);
    const state = row.oauth_state;
    if (row.owner === "user") {
      return yield* invalid("Sign in to a personal connection from its server");
    }
    if (state === null) {
      return yield* invalid("Only OAuth credentials sign in");
    }
    const secret = yield* store.unseal(row);
    const clientSecret = CredentialStore.Secret.guards.OAuth(secret) ? secret.clientSecret : null;
    return yield* signIn.start(row, member.userId, state.settings, state.serverUrl, clientSecret, options.returnTo);
  });

  return CredentialManagement.of({ list, create, update, remove, authorize });
});

export const CredentialManagementLive = Layer.effect(CredentialManagement, makeCredentialManagement());
