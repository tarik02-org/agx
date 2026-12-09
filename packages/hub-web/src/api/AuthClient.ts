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

/**
 * A Better Auth call failed: the server could not be reached (`cause`, what the client threw), it answered with an
 * error (`status`, `code`), or its answer lacked what the call needs. `description` is the text the user is shown.
 */
export class AuthClientError extends Schema.TaggedError<AuthClientError>()("AuthClientError", {
  operation: Schema.String,
  status: Schema.optional(Schema.Int),
  code: Schema.optional(Schema.String),
  description: Schema.String,
  // What the Better Auth client threw: the boundary, where nothing narrower is known.
  cause: Schema.optional(Schema.Defect()),
}) {
  override get message(): string {
    const status = this.status === undefined ? "" : ` (HTTP ${this.status})`;
    const code = this.code === undefined ? "" : ` ${this.code}`;
    return `Auth call ${this.operation} failed${status}${code}`;
  }
}

/** The user closed the browser's prompt (a passkey's): nothing failed, and nothing is told. */
export class AuthCancelled extends Schema.TaggedError<AuthCancelled>()("AuthCancelled", {
  operation: Schema.String,
  code: Schema.optional(Schema.String),
}) {
  override get message(): string {
    return `Auth call ${this.operation} was cancelled`;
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
    readonly signInWithProvider: (
      providerId: string,
      callbackURL: string,
    ) => Effect.Effect<void, AuthClientError | AuthCancelled>;
    readonly signInWithPasskey: Effect.Effect<void, AuthClientError | AuthCancelled>;
    readonly signInWithPassword: (
      email: string,
      password: string,
    ) => Effect.Effect<PasswordSignIn, AuthClientError | AuthCancelled>;
    /** Creates the account and signs it in. */
    readonly signUpWithPassword: (
      account: { readonly email: string; readonly name: string; readonly password: string },
      proof: SignUpProof,
    ) => Effect.Effect<void, AuthClientError | AuthCancelled>;
    /** Finishes a password sign-in with a code of the authenticator app, or a backup code. */
    readonly verifySecondFactor: (code: string) => Effect.Effect<void, AuthClientError | AuthCancelled>;
    readonly security: Effect.Effect<Security, AuthClientError | AuthCancelled>;
    readonly changePassword: (current: string, next: string) => Effect.Effect<void, AuthClientError | AuthCancelled>;
    /** Starts setting TOTP up; it is on once `confirmTotp` took a code of the app. */
    readonly enableTotp: (password: string) => Effect.Effect<TotpSetup, AuthClientError | AuthCancelled>;
    readonly confirmTotp: (code: string) => Effect.Effect<void, AuthClientError | AuthCancelled>;
    /** Turns the second factor off; takes the password and a code (or a backup code). */
    readonly disableTotp: (password: string, code: string) => Effect.Effect<void, AuthClientError | AuthCancelled>;
    /** Replaces the backup codes; the old ones stop working. */
    readonly regenerateBackupCodes: (
      password: string,
    ) => Effect.Effect<ReadonlyArray<string>, AuthClientError | AuthCancelled>;
    readonly addPasskey: (name: string) => Effect.Effect<void, AuthClientError | AuthCancelled>;
    readonly listPasskeys: Effect.Effect<ReadonlyArray<Passkey>, AuthClientError | AuthCancelled>;
    readonly deletePasskey: (id: string) => Effect.Effect<void, AuthClientError | AuthCancelled>;
    readonly signOut: Effect.Effect<void, AuthClientError | AuthCancelled>;
  }
>()("@agx-hub/web/api/AuthClient") {}
