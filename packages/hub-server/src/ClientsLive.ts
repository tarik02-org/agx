import * as Client from "@agx-hub/domain/Client";
import * as ContextTag from "@agx-hub/domain/ContextTag";
import * as Organization from "@agx-hub/domain/Organization";
import * as Resource from "@agx-hub/domain/Resource";
import type * as Session from "@agx-hub/domain/Session";
import * as Digest from "effect/crypto/Digest";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import { AuthStore } from "./AuthStore.ts";
import { ClientStore } from "./ClientStore.ts";
import { McpContextStore } from "./McpContextStore.ts";
import * as RandomId from "./RandomId.ts";
import { RuleStore } from "./RuleStore.ts";
import * as Transactions from "./Transactions.ts";
import { Clients, secretPrefix } from "./Clients.ts";
import type { Holder } from "./Clients.ts";

/** How many leading characters of a secret are kept in the clear to recognise it by. */
const shownLength = secretPrefix.length + 6;

/**
 * Deletes the grants OAuth clients hold for a user's client in Better Auth's tables (consents and tokens) and the
 * contexts of their sessions: every OAuth client's, or `oauthClientId`'s. Answers the consents deleted.
 */
const deleteGrants = Effect.fn("Clients.deleteGrants")(function* (
  userId: string,
  clientId: string,
  oauthClientId?: string,
) {
  const authStore = yield* AuthStore;
  const grants = { userId, clientId, oauthClientId };
  yield* authStore.deleteOAuthTokens(grants);
  yield* (yield* McpContextStore).deleteOAuth(grants);
  return yield* authStore.deleteOAuthConsents(grants);
});

/**
 * Deletes a user's client, revoking every credential of it: its OAuth grants, which record the client as their Better
 * Auth reference ID (see `Auth`), and, by cascade, its API tokens, contexts and approvals.
 */
export const deleteClient = Effect.fn("Clients.deleteClient")(function* (userId: string, clientId: string) {
  yield* deleteGrants(userId, clientId);
  yield* (yield* ClientStore).delete(clientId);
});

export const makeClients = Effect.fn("makeClients")(function* () {
  const store = yield* ClientStore;
  const rules = yield* RuleStore;
  const transactions = yield* Transactions.Transactions;
  const stores = yield* Effect.context<AuthStore | ClientStore | McpContextStore>();
  const random = yield* SecureRandom.SecureRandom;
  const digest = yield* Digest.Digest;

  const hash = (secret: string) => digest.digestHex(Digest.sha256, new TextEncoder().encode(secret));

  const list = Effect.fn("Clients.list")(function* (userId: Session.UserId) {
    return yield* store.list(userId);
  });

  const get = Effect.fn("Clients.get")(function* (userId: Session.UserId, clientId: Client.ClientId) {
    const found = yield* store.find({ userId, clientId });
    if (Option.isNone(found)) {
      return yield* new Client.ClientNotFound({ clientId });
    }
    return found.value;
  });

  const create = Effect.fn("Clients.create")(function* (
    userId: Session.UserId,
    request: Client.CreateClient,
    organizationId: Session.OrganizationId | null,
  ) {
    if (organizationId === null) {
      return yield* new Organization.NoOrganization({ message: "Join an organization before adding a client" });
    }
    const id = yield* RandomId.make("cli_").pipe(Effect.provideService(SecureRandom.SecureRandom, random));
    const inserted = yield* store.insert({
      id,
      organizationId,
      userId,
      slug: Resource.slugify(request.name),
      name: request.name,
      tags: request.tags ?? [],
      toolLoading: request.toolLoading ?? "native",
      manage: request.manage ?? false,
    });
    if (!inserted) {
      return yield* new Client.ClientNameTaken({ clientName: request.name });
    }
    // SAFETY: the ID was generated above in the `ClientId` format. Inserted just now, it is found.
    return yield* get(userId, id as Client.ClientId).pipe(Effect.catchTag("ClientNotFound", Effect.die));
  });

  const update = Effect.fn("Clients.update")(function* (
    userId: Session.UserId,
    clientId: Client.ClientId,
    request: Client.UpdateClient,
  ) {
    const current = yield* get(userId, clientId);
    const name = request.name ?? current.name;
    const updated = yield* store.update({
      userId,
      clientId,
      name,
      tags: request.tags ?? current.tags,
      toolLoading: request.toolLoading ?? current.toolLoading,
      manage: request.manage ?? current.manage,
    });
    if (!updated) {
      return yield* new Client.ClientNameTaken({ clientName: name });
    }
    return yield* get(userId, clientId);
  });

  const remove = Effect.fn("Clients.remove")(function* (userId: Session.UserId, clientId: Client.ClientId) {
    const client = yield* get(userId, clientId);
    yield* transactions.run(
      Effect.gen(function* () {
        yield* rules.dropClientTag({ userId, tag: ContextTag.client(client.slug) });
        yield* deleteClient(userId, clientId).pipe(Effect.provideContext(stores));
      }),
    );
  });

  const removeAllIn = Effect.fn("Clients.removeAllIn")(function* (
    userId: Session.UserId,
    organizationId: Session.OrganizationId,
  ) {
    yield* transactions.run(
      Effect.gen(function* () {
        const ids = yield* store.idsIn({ userId, organizationId });
        yield* Effect.forEach(ids, (id) => deleteClient(userId, id), { discard: true });
      }).pipe(Effect.provideContext(stores)),
    );
  });

  const resolve = (
    userId: Session.UserId,
    choice: Client.ClientChoice,
    organizationId: Session.OrganizationId | null,
  ) =>
    Client.ClientChoice.match(choice, {
      Existing: ({ clientId }) => get(userId, clientId),
      New: ({ name }) => create(userId, { name }, organizationId),
    });

  const createApiToken = Effect.fn("Clients.createApiToken")(function* (
    userId: Session.UserId,
    clientId: Client.ClientId,
    request: Client.CreateApiToken,
  ) {
    yield* get(userId, clientId);
    const [id, secret] = yield* Effect.all([RandomId.make("tok_"), RandomId.secret(secretPrefix)]).pipe(
      Effect.provideService(SecureRandom.SecureRandom, random),
    );
    yield* store.insertApiToken({
      id,
      clientId,
      name: request.name,
      prefix: secret.slice(0, shownLength),
      secretHash: yield* hash(secret),
    });
    const token = (yield* get(userId, clientId)).apiTokens.find((found) => found.id === id);
    if (token === undefined) {
      return yield* Effect.die("An API token vanished as it was created");
    }
    return { token, secret };
  });

  const revokeApiToken = Effect.fn("Clients.revokeApiToken")(function* (
    userId: Session.UserId,
    clientId: Client.ClientId,
    tokenId: Client.ApiTokenId,
  ) {
    yield* get(userId, clientId);
    if (!(yield* store.deleteApiToken({ tokenId, clientId }))) {
      return yield* new Client.ApiTokenNotFound({ tokenId });
    }
  });

  const revokeOAuthGrant = Effect.fn("Clients.revokeOAuthGrant")(function* (
    userId: Session.UserId,
    clientId: Client.ClientId,
    oauthClientId: string,
  ) {
    yield* get(userId, clientId);
    const revoked = yield* transactions.run(
      deleteGrants(userId, clientId, oauthClientId).pipe(Effect.provideContext(stores)),
    );
    if (revoked === 0) {
      return yield* new Client.OAuthGrantNotFound({ oauthClientId, clientId });
    }
  });

  const authenticate = Effect.fn("Clients.authenticate")(function* (secret: string) {
    if (!secret.startsWith(secretPrefix)) {
      return Option.none<Holder>();
    }
    const found = yield* store.findBySecretHash(yield* hash(secret));
    if (Option.isSome(found)) {
      yield* store.touchApiToken(found.value.tokenId);
    }
    return found;
  });

  return Clients.of({
    list,
    get,
    create,
    update,
    remove,
    removeAllIn,
    resolve,
    createApiToken,
    revokeApiToken,
    revokeOAuthGrant,
    authenticate,
  });
});

export const ClientsLive: Layer.Layer<
  Clients,
  never,
  Transactions.Transactions | AuthStore | ClientStore | McpContextStore | RuleStore
> = Layer.effect(Clients, makeClients()).pipe(
  Layer.provide(Digest.layerWebCrypto),
  Layer.provide(SecureRandom.layerWebCrypto),
);
