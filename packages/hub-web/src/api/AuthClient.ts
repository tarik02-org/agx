/**
 * The Better Auth browser client, wrapped: the one web module that imports it. It runs what only the browser can do
 * (redirecting to an identity provider, the WebAuthn passkey ceremony, signing out) and Better Auth's own account
 * routes (passwords, second factors); everything else goes through the typed agx hub API (`HubClient`).
 *
 * `oauthProviderClient` adds the signed authorization query of the page it runs on to sign-in requests, so signing
 * in on the page the authorization server sent a harness's user to resumes that authorization afterwards.
 */
import { oauthProviderClient } from "@better-auth/oauth-provider/client";
import { passkeyClient } from "@better-auth/passkey/client";
import { createAuthClient } from "better-auth/client";
import { twoFactorClient } from "better-auth/client/plugins";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";

export class AuthClientError extends Schema.TaggedError<AuthClientError>()("AuthClientError", {
  operation: Schema.String,
  status: Schema.optional(Schema.Int),
  description: Schema.String,
  /** The user closed the browser's prompt (a passkey's): nothing failed, and nothing is told. */
  cancelled: Schema.optional(Schema.Boolean),
  cause: Schema.optional(Schema.Defect()),
}) {
  override get message(): string {
    return this.description;
  }
}

/** What a password sign-up proves the address is entitled to an account with. */
export type SignUpProof =
  | { readonly invitationId: string; readonly bootstrapToken?: undefined }
  | { readonly bootstrapToken: string; readonly invitationId?: undefined };

/** What a password sign-in comes to: signed in, or waiting for a second factor. */
export type PasswordSignIn = "signedIn" | "secondFactor";

/** TOTP set up but not yet on: the authenticator app's URI (for the QR code) and the backup codes, shown once. */
export interface TotpSetup {
  readonly totpURI: string;
  readonly backupCodes: ReadonlyArray<string>;
}

/** How the signed-in user signs in: whether they have a password, and whether it asks for a second factor. */
export interface Security {
  readonly hasPassword: boolean;
  readonly twoFactorEnabled: boolean;
}

export interface Passkey {
  readonly id: string;
  readonly name: string | null;
  readonly createdAt: DateTime.Utc;
}

export class AuthClient extends Context.Service<
  AuthClient,
  {
    /** Sends the browser to the provider; it comes back to `callbackURL` signed in. */
    readonly signInWithProvider: (providerId: string, callbackURL: string) => Effect.Effect<void, AuthClientError>;
    readonly signInWithPasskey: Effect.Effect<void, AuthClientError>;
    readonly signInWithPassword: (email: string, password: string) => Effect.Effect<PasswordSignIn, AuthClientError>;
    /** Creates the account and signs it in. */
    readonly signUpWithPassword: (
      account: { readonly email: string; readonly name: string; readonly password: string },
      proof: SignUpProof,
    ) => Effect.Effect<void, AuthClientError>;
    /** Finishes a password sign-in with a code of the authenticator app, or a backup code. */
    readonly verifySecondFactor: (code: string) => Effect.Effect<void, AuthClientError>;
    readonly security: Effect.Effect<Security, AuthClientError>;
    readonly changePassword: (current: string, next: string) => Effect.Effect<void, AuthClientError>;
    /** Starts setting TOTP up; it is on once `confirmTotp` took a code of the app. */
    readonly enableTotp: (password: string) => Effect.Effect<TotpSetup, AuthClientError>;
    readonly confirmTotp: (code: string) => Effect.Effect<void, AuthClientError>;
    /** Turns the second factor off; takes the password and a code (or a backup code). */
    readonly disableTotp: (password: string, code: string) => Effect.Effect<void, AuthClientError>;
    /** Replaces the backup codes; the old ones stop working. */
    readonly regenerateBackupCodes: (password: string) => Effect.Effect<ReadonlyArray<string>, AuthClientError>;
    readonly addPasskey: (name: string) => Effect.Effect<void, AuthClientError>;
    readonly listPasskeys: Effect.Effect<ReadonlyArray<Passkey>, AuthClientError>;
    readonly deletePasskey: (id: string) => Effect.Effect<void, AuthClientError>;
    readonly signOut: Effect.Effect<void, AuthClientError>;
  }
>()("@agx-hub/web/api/AuthClient") {}

/** What every Better Auth client call answers: data, or an error it describes. */
interface Answer<A> {
  readonly data: A | null;
  readonly error: {
    readonly message?: string | undefined;
    readonly status: number;
    readonly code?: string | undefined;
  } | null;
}

/**
 * Whether a failure is a browser prompt the user closed: the passkey plugin's codes for it, and WebAuthn's
 * `NotAllowedError`, which the plugin passes on with the browser's message only (it also stands for a prompt that
 * timed out, which the user left as well).
 */
const cancelledCodes = new Set(["AUTH_CANCELLED", "REGISTRATION_CANCELLED", "ERROR_CEREMONY_ABORTED"]);
const isCancelled = (error: { readonly code?: string | undefined; readonly message?: string | undefined }) =>
  cancelledCodes.has(error.code ?? "") || (error.message ?? "").includes("timed out or was not allowed");

const call = <A>(operation: string, request: () => Promise<Answer<A>>) =>
  Effect.tryPromise({
    try: request,
    catch: (cause) => new AuthClientError({ operation, description: "The server could not be reached", cause }),
  }).pipe(
    Effect.flatMap((answer) =>
      answer.error === null
        ? Effect.succeed(answer.data)
        : Effect.fail(
            new AuthClientError({
              operation,
              status: answer.error.status,
              description: answer.error.message ?? `Sign-in failed (HTTP ${answer.error.status})`,
              cancelled: isCancelled(answer.error),
            }),
          ),
    ),
  );

/** Authenticator apps show six digits; anything else is taken for a backup code. */
const isTotpCode = (code: string) => /^\d{6}$/.test(code);

export const make = Effect.sync(() => {
  const client = createAuthClient({
    // Relative to the origin that served the app, like the API.
    basePath: "/api/auth",
    plugins: [passkeyClient(), twoFactorClient(), oauthProviderClient()],
  });

  return AuthClient.of({
    signInWithProvider: (providerId, callbackURL) =>
      call("signInWithProvider", () =>
        client.signIn.social({
          provider: providerId,
          callbackURL,
          errorCallbackURL: "/sign-in",
        }),
      ).pipe(Effect.asVoid),
    signInWithPasskey: call("signInWithPasskey", () => client.signIn.passkey()).pipe(Effect.asVoid),
    signInWithPassword: (email, password) =>
      call("signInWithPassword", () => client.signIn.email({ email, password })).pipe(
        Effect.map((answer): PasswordSignIn =>
          answer !== null && "twoFactorRedirect" in answer && answer.twoFactorRedirect === true
            ? "secondFactor"
            : "signedIn",
        ),
      ),
    signUpWithPassword: (account, proof) =>
      call("signUpWithPassword", () => client.signUp.email({ ...account, ...proof })).pipe(Effect.asVoid),
    verifySecondFactor: (code) =>
      call("verifySecondFactor", () =>
        isTotpCode(code)
          ? client.twoFactor.verifyTotp({ code })
          : client.twoFactor.verifyBackupCode({ code: code.trim() }),
      ).pipe(Effect.asVoid),
    security: Effect.all([
      call("security", () => client.listAccounts()),
      call("security", () => client.getSession({ query: { disableCookieCache: true } })),
    ]).pipe(
      Effect.map(([accounts, session]) => ({
        hasPassword: (accounts ?? []).some((account) => account.providerId === "credential"),
        twoFactorEnabled: session?.user.twoFactorEnabled === true,
      })),
    ),
    changePassword: (current, next) =>
      call("changePassword", () =>
        client.changePassword({ currentPassword: current, newPassword: next, revokeOtherSessions: true }),
      ).pipe(Effect.asVoid),
    enableTotp: (password) =>
      call("enableTotp", () => client.twoFactor.enable({ password, method: "totp" })).pipe(
        Effect.flatMap((answer) =>
          answer?.method !== "totp"
            ? Effect.fail(new AuthClientError({ operation: "enableTotp", description: "The server set up no TOTP" }))
            : Effect.succeed({ totpURI: answer.totpURI, backupCodes: answer.backupCodes }),
        ),
      ),
    confirmTotp: (code) => call("confirmTotp", () => client.twoFactor.verifyTotp({ code })).pipe(Effect.asVoid),
    disableTotp: (password, code) =>
      call("disableTotp", () =>
        // `code` is agx hub's own field: the server asks for a second factor before turning it off.
        client.$fetch("/two-factor/disable", { method: "POST", body: { password, code: code.trim() } }),
      ).pipe(Effect.asVoid),
    regenerateBackupCodes: (password) =>
      call("regenerateBackupCodes", () => client.twoFactor.generateBackupCodes({ password })).pipe(
        Effect.map((answer) => answer?.backupCodes ?? []),
      ),
    addPasskey: (name) => call("addPasskey", () => client.passkey.addPasskey({ name })).pipe(Effect.asVoid),
    listPasskeys: call("listPasskeys", () => client.passkey.listUserPasskeys()).pipe(
      Effect.map((passkeys) =>
        (passkeys ?? []).map((passkey) => ({
          id: passkey.id,
          name: passkey.name ?? null,
          createdAt: DateTime.makeUnsafe(passkey.createdAt),
        })),
      ),
    ),
    deletePasskey: (id) => call("deletePasskey", () => client.passkey.deletePasskey({ id })).pipe(Effect.asVoid),
    signOut: call("signOut", () => client.signOut()).pipe(Effect.asVoid),
  });
});

export const layer = Layer.effect(AuthClient, make);
