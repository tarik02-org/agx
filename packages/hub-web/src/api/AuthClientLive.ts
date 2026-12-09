/**
 * `oauthProviderClient` adds the signed authorization query of the page it runs on to sign-in requests, so signing
 * in on the page the authorization server sent a harness's user to resumes that authorization afterwards.
 */
import { oauthProviderClient } from "@better-auth/oauth-provider/client";
import { passkeyClient } from "@better-auth/passkey/client";
import { createAuthClient } from "better-auth/client";
import { twoFactorClient } from "better-auth/client/plugins";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { AuthCancelled, AuthClient, AuthClientError } from "./AuthClient.ts";
import type { PasswordSignIn } from "./AuthClient.ts";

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

/** The error's code, as a field to spread (`exactOptionalPropertyTypes`: absent, not `undefined`). */
const codeOf = (error: { readonly code?: string | undefined }) =>
  error.code === undefined ? {} : { code: error.code };

const call = <A>(operation: string, request: () => Promise<Answer<A>>) =>
  Effect.tryPromise({
    try: request,
    catch: (cause) => new AuthClientError({ operation, description: "The server could not be reached", cause }),
  }).pipe(
    Effect.flatMap((answer): Effect.Effect<A | null, AuthClientError | AuthCancelled> =>
      answer.error === null
        ? Effect.succeed(answer.data)
        : isCancelled(answer.error)
          ? Effect.fail(new AuthCancelled({ operation, ...codeOf(answer.error) }))
          : Effect.fail(
              new AuthClientError({
                operation,
                status: answer.error.status,
                ...codeOf(answer.error),
                description: answer.error.message ?? `Sign-in failed (HTTP ${answer.error.status})`,
              }),
            ),
    ),
  );

/** Authenticator apps show six digits; anything else is taken for a backup code. */
const isTotpCode = (code: string) => /^\d{6}$/.test(code);

export const makeAuthClient = Effect.fn("makeAuthClient")(() =>
  Effect.sync(() => {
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
  }),
);

export const AuthClientLive = Layer.effect(AuthClient, makeAuthClient());
