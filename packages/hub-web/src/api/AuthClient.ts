/**
 * The Better Auth browser client, wrapped (`AuthClientLive` is the one web module that imports it). It runs what only
 * the browser can do (redirecting to an identity provider, the WebAuthn passkey ceremony, signing out) and Better
 * Auth's own account routes (passwords, second factors); everything else goes through the typed agx hub API
 * (`HubClient`).
 */
import * as Context from "effect/Context";
import type * as DateTime from "effect/DateTime";
import type * as Effect from "effect/Effect";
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
