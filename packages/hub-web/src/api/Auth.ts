/** The Better Auth calls the app makes: signing in and out, and the signed-in user's passwords, second factor and passkeys. */
import * as Effect from "effect/Effect";
import { AuthClient } from "./AuthClient.ts";
import type { SignUpProof } from "./AuthClient.ts";

/** Sends the browser to the provider; it comes back to `callbackURL` signed in. */
export const signInWithProvider = Effect.fn("Auth.signInWithProvider")(function* (
  providerId: string,
  callbackURL: string,
) {
  const auth = yield* AuthClient;
  return yield* auth.signInWithProvider(providerId, callbackURL);
});

export const signInWithPasskey = Effect.fn("Auth.signInWithPasskey")(function* () {
  const auth = yield* AuthClient;
  return yield* auth.signInWithPasskey;
});

export const signInWithPassword = Effect.fn("Auth.signInWithPassword")(function* (email: string, password: string) {
  const auth = yield* AuthClient;
  return yield* auth.signInWithPassword(email, password);
});

/** Creates the account and signs it in. */
export const signUpWithPassword = Effect.fn("Auth.signUpWithPassword")(function* (
  account: { readonly email: string; readonly name: string; readonly password: string },
  proof: SignUpProof,
) {
  const auth = yield* AuthClient;
  return yield* auth.signUpWithPassword(account, proof);
});

/** Finishes a password sign-in with a code of the authenticator app, or a backup code. */
export const verifySecondFactor = Effect.fn("Auth.verifySecondFactor")(function* (code: string) {
  const auth = yield* AuthClient;
  return yield* auth.verifySecondFactor(code);
});

export const signOut = Effect.fn("Auth.signOut")(function* () {
  const auth = yield* AuthClient;
  return yield* auth.signOut;
});

/** Whether the signed-in user has a password and a second factor. */
export const security = Effect.fn("Auth.security")(function* () {
  const auth = yield* AuthClient;
  return yield* auth.security;
});

export const changePassword = Effect.fn("Auth.changePassword")(function* (current: string, next: string) {
  const auth = yield* AuthClient;
  return yield* auth.changePassword(current, next);
});

/** Starts setting TOTP up; it is on once `confirmTotp` took a code of the app. */
export const enableTotp = Effect.fn("Auth.enableTotp")(function* (password: string) {
  const auth = yield* AuthClient;
  return yield* auth.enableTotp(password);
});

export const confirmTotp = Effect.fn("Auth.confirmTotp")(function* (code: string) {
  const auth = yield* AuthClient;
  return yield* auth.confirmTotp(code);
});

/** Turns the second factor off; takes the password and a code (or a backup code). */
export const disableTotp = Effect.fn("Auth.disableTotp")(function* (password: string, code: string) {
  const auth = yield* AuthClient;
  return yield* auth.disableTotp(password, code);
});

/** Replaces the backup codes; the old ones stop working. */
export const regenerateBackupCodes = Effect.fn("Auth.regenerateBackupCodes")(function* (password: string) {
  const auth = yield* AuthClient;
  return yield* auth.regenerateBackupCodes(password);
});

export const listPasskeys = Effect.fn("Auth.listPasskeys")(function* () {
  const auth = yield* AuthClient;
  return yield* auth.listPasskeys;
});

export const addPasskey = Effect.fn("Auth.addPasskey")(function* (name: string) {
  const auth = yield* AuthClient;
  return yield* auth.addPasskey(name);
});

export const deletePasskey = Effect.fn("Auth.deletePasskey")(function* (id: string) {
  const auth = yield* AuthClient;
  return yield* auth.deletePasskey(id);
});
