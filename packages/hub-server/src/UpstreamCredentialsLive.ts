import * as Credential from "@agx-hub/domain/Credential";
import type * as Session from "@agx-hub/domain/Session";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import type * as HttpClient from "effect/http/HttpClient";
import type * as AuthConfig from "./AuthConfig.ts";
import type * as Configuration from "./Configuration.ts";
import * as CredentialManagement from "./CredentialManagement.ts";
import { CredentialManagementLive } from "./CredentialManagementLive.ts";
import type * as CredentialStore from "./CredentialStore.ts";
import type * as Encryption from "./Encryption.ts";
import * as EventBus from "./EventBus.ts";
import type * as ServerSecretStore from "./ServerSecretStore.ts";
import type * as Transactions from "./Transactions.ts";
import type * as NetworkGuard from "./NetworkGuard.ts";
import type * as Organizations from "./Organizations.ts";
import * as UpstreamAccess from "./UpstreamAccess.ts";
import { UpstreamAccessLive } from "./UpstreamAccessLive.ts";
import * as UpstreamConnections from "./UpstreamConnections.ts";
import { UpstreamConnectionsLive } from "./UpstreamConnectionsLive.ts";
import type * as UpstreamOAuthStore from "./UpstreamOAuthStore.ts";
import * as UpstreamSignIn from "./UpstreamSignIn.ts";
import { UpstreamSignInLive } from "./UpstreamSignInLive.ts";
import type * as MemberAccess from "./MemberAccess.ts";
import { UpstreamCredentials } from "./UpstreamCredentials.ts";
import type { Completed } from "./UpstreamCredentials.ts";

/**
 * The parts behind the facade, built afresh for each instance: a replica's sign-in locks are its own, so only the
 * database coordinates it with the others.
 */
const layerParts = Layer.mergeAll(CredentialManagementLive, UpstreamConnectionsLive, UpstreamAccessLive).pipe(
  Layer.provideMerge(UpstreamSignInLive),
);

export const makeUpstreamCredentials = Effect.fn("makeUpstreamCredentials")(function* () {
  const events = yield* EventBus.EventBus;
  const signIn = yield* UpstreamSignIn.UpstreamSignIn;
  const management = yield* CredentialManagement.CredentialManagement;
  const connections = yield* UpstreamConnections.UpstreamConnections;
  const upstream = yield* UpstreamAccess.UpstreamAccess;

  // What agx hub can reach changes with credentials: announce it once committed, so MCP connections list again.
  const selectionChanged = (organizationId: Session.OrganizationId | null, userId: Session.UserId | null) =>
    events.publish(EventBus.Event.cases.SelectionChanged.make({ organizationId, userId }));
  const shared = (member: MemberAccess.Member) => selectionChanged(member.membership.id, null);
  const personal = (member: MemberAccess.Member) => selectionChanged(member.membership.id, member.userId);

  return UpstreamCredentials.of({
    list: management.list,
    create: (member, request) => Effect.tap(management.create(member, request), () => shared(member)),
    update: (member, credentialId, request) =>
      Effect.tap(management.update(member, credentialId, request), () => shared(member)),
    remove: (member, credentialId) => Effect.tap(management.remove(member, credentialId), () => shared(member)),
    authorize: management.authorize,
    connections: connections.connections,
    connect: (member, resourceId, connection, secret) =>
      Effect.tap(connections.connect(member, resourceId, connection, secret), () => personal(member)),
    renameConnection: (member, resourceId, connection, name) =>
      Effect.tap(connections.rename(member, resourceId, connection, name), () => personal(member)),
    // Which connection serves what is by name, not order: nothing for MCP connections to list again.
    reorderConnections: connections.reorder,
    disconnect: (member, resourceId, connection) =>
      Effect.tap(connections.disconnect(member, resourceId, connection), () => personal(member)),
    authorizeConnection: connections.authorize,
    // A sign-in finishes a personal connection (the user lists again) or a shared credential (the organization does), in
    // the credential's organization.
    complete: (userId, redirectedTo) =>
      signIn.complete(userId, redirectedTo).pipe(
        Effect.tap(({ credential, organizationId }) =>
          selectionChanged(organizationId, Credential.Owner.guards.User(credential.owner) ? userId : null),
        ),
        Effect.map(({ credential, returnTo }): Completed => ({ credential, returnTo })),
      ),
    setClientSecret: (organizationId, resourceId, method, clientSecret) =>
      Effect.tap(connections.setClientSecret(organizationId, resourceId, method, clientSecret), () =>
        selectionChanged(organizationId, null),
      ),
    access: upstream.access,
    transform: upstream.transform,
  });
}, Effect.provide(layerParts));

export const UpstreamCredentialsLive: Layer.Layer<
  UpstreamCredentials,
  never,
  | CredentialStore.CredentialStore
  | UpstreamOAuthStore.UpstreamOAuthStore
  | ServerSecretStore.ServerSecretStore
  | Transactions.Transactions
  | Encryption.Encryption
  | Configuration.Configuration
  | Organizations.Organizations
  | AuthConfig.AuthConfig
  | HttpClient.HttpClient
  | EventBus.EventBus
  | NetworkGuard.NetworkGuard
> = Layer.effect(UpstreamCredentials, makeUpstreamCredentials());
