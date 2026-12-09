/**
 * Email and password: signing in (with the second factor when it is on), creating an account from an invitation or
 * the bootstrap token, and the pieces of setting TOTP up.
 */
import * as Session from "@agx-hub/domain/Session";
import { useMutation } from "@tanstack/react-query";
import * as Schema from "effect/Schema";
import { useState } from "react";
import * as QRCode from "qrcode";
import * as Auth from "#/api/Auth.ts";
import { runtime } from "#/api/runtime.ts";
import type { AuthClient } from "#/api/AuthClient.ts";
import { filled, formSchema, submitHandler, useAppForm } from "#/components/form.tsx";
import type { Rule } from "#/components/form.tsx";
import { cn } from "#/lib/utils.ts";

/** Whether a typed text looks like an email address; the server checks it properly. */
const isEmail = (value: string) => /^[^\s@]+@[^\s@]+$/.test(value.trim());

/** The rules of a new password and its confirmation. */
export const newPasswordRules = (password: string, confirm: string): ReadonlyArray<Rule> => [
  [
    ["password"],
    password.length >= Session.passwordLength.min,
    `Use at least ${Session.passwordLength.min} characters`,
  ],
  [["password"], password.length <= Session.passwordLength.max, `Use at most ${Session.passwordLength.max} characters`],
  [["confirm"], confirm === password, "The passwords do not match"],
];

export const passwordDescription = `${Session.passwordLength.min} to ${Session.passwordLength.max} characters; a few unrelated words make a good one.`;

const SignInForm = formSchema({ email: Schema.String, password: Schema.String }, (value) => [
  [["email"], isEmail(value.email), "Enter your email address"],
  [["password"], value.password.length > 0, "Enter your password"],
]);

const CodeForm = formSchema({ code: Schema.String }, (value) => [
  [["code"], filled(value.code), "Enter the code your authenticator app shows, or a backup code"],
]);

/**
 * Signing in with an email address and a password, then, when the account has a second factor, its code. Which step
 * it is on is component state: a pending sign-in has no URL.
 */
export function PasswordSignIn({ onSignedIn }: { readonly onSignedIn: () => void }) {
  const [step, setStep] = useState<"password" | "code">("password");
  const signIn = useMutation({
    meta: { error: { title: "Could not sign you in" } },
    mutationFn: (values: typeof SignInForm.Type) =>
      runtime.runPromise(Auth.signInWithPassword(values.email.trim(), values.password)),
    onSuccess: (outcome) => (outcome === "secondFactor" ? setStep("code") : onSignedIn()),
  });
  const form = useAppForm({
    defaultValues: { email: "", password: "" },
    validators: { onChange: SignInForm },
    onSubmit: ({ value }) =>
      signIn.mutateAsync(value).then(
        () => undefined,
        () => undefined,
      ),
  });
  if (step === "code") {
    return <SecondFactor onSignedIn={onSignedIn} onRestart={() => setStep("password")} />;
  }
  return (
    <form className="grid gap-3" noValidate onSubmit={submitHandler(form)}>
      <form.AppField name="email">
        {(field) => <field.TextField label="Email" type="email" autoComplete="username" />}
      </form.AppField>
      <form.AppField name="password">
        {(field) => <field.TextField label="Password" type="password" autoComplete="current-password" />}
      </form.AppField>
      <form.AppForm>
        <form.SubmitButton size="lg" pendingLabel="Signing in…">
          Sign in with password
        </form.SubmitButton>
      </form.AppForm>
    </form>
  );
}

function SecondFactor({ onSignedIn, onRestart }: { readonly onSignedIn: () => void; readonly onRestart: () => void }) {
  const verify = useMutation({
    meta: { error: { title: "Could not verify the code" } },
    mutationFn: (code: string) => runtime.runPromise(Auth.verifySecondFactor(code.trim())),
    onSuccess: onSignedIn,
  });
  const form = useAppForm({
    defaultValues: { code: "" },
    validators: { onChange: CodeForm },
    onSubmit: ({ value }) =>
      verify.mutateAsync(value.code).then(
        () => undefined,
        () => undefined,
      ),
  });
  return (
    <form className="grid gap-3" noValidate onSubmit={submitHandler(form)}>
      <form.AppField name="code">
        {(field) => (
          <field.TextField
            label="Authentication code"
            inputMode="text"
            autoComplete="one-time-code"
            autoFocus
            description="The six digits your authenticator app shows, or one of your backup codes."
          />
        )}
      </form.AppField>
      <form.AppForm>
        <form.SubmitButton size="lg" pendingLabel="Verifying…">
          Verify
        </form.SubmitButton>
      </form.AppForm>
      <button type="button" className="text-sm text-muted-foreground hover:text-foreground" onClick={onRestart}>
        Start over
      </button>
    </form>
  );
}

const SignUpForm = formSchema(
  { email: Schema.String, name: Schema.String, password: Schema.String, confirm: Schema.String },
  (value) => [
    [["email"], isEmail(value.email), "Enter your email address"],
    [["name"], filled(value.name), "Enter your name"],
    ...newPasswordRules(value.password, value.confirm),
  ],
);

/**
 * Creating an account with a password, signed in once it exists. `email` fixes the address (an invitation's);
 * without it, the form asks for one.
 */
export function PasswordSignUp({
  email,
  proof,
  submitLabel,
  onCreated,
}: {
  readonly email?: string | undefined;
  readonly proof: Parameters<AuthClient["Service"]["signUpWithPassword"]>[1];
  readonly submitLabel: string;
  readonly onCreated: () => Promise<void>;
}) {
  const signUp = useMutation({
    meta: { error: { title: "Could not create your account" } },
    mutationFn: (values: typeof SignUpForm.Type) =>
      runtime
        .runPromise(
          Auth.signUpWithPassword(
            { email: values.email.trim(), name: values.name.trim(), password: values.password },
            proof,
          ),
        )
        .then(onCreated),
  });
  const form = useAppForm({
    defaultValues: { email: email ?? "", name: "", password: "", confirm: "" },
    validators: { onChange: SignUpForm },
    onSubmit: ({ value }) =>
      signUp.mutateAsync(value).then(
        () => undefined,
        () => undefined,
      ),
  });
  return (
    <form className="grid gap-3" noValidate onSubmit={submitHandler(form)}>
      <form.AppField name="email">
        {(field) => (
          <field.TextField
            label="Email"
            type="email"
            autoComplete="username"
            readOnly={email !== undefined}
            description={email === undefined ? undefined : "The address you were invited with."}
          />
        )}
      </form.AppField>
      <form.AppField name="name">
        {(field) => <field.TextField label="Name" autoComplete="name" maxLength={200} />}
      </form.AppField>
      <form.AppField name="password">
        {(field) => (
          <field.TextField
            label="Password"
            type="password"
            autoComplete="new-password"
            maxLength={Session.passwordLength.max}
            description={passwordDescription}
          />
        )}
      </form.AppField>
      <form.AppField name="confirm">
        {(field) => (
          <field.TextField
            label="Confirm password"
            type="password"
            autoComplete="new-password"
            maxLength={Session.passwordLength.max}
          />
        )}
      </form.AppField>
      <form.AppForm>
        <form.SubmitButton pendingLabel="Creating…">{submitLabel}</form.SubmitButton>
      </form.AppForm>
    </form>
  );
}

/** The `otpauth://` URI as a QR code, drawn as SVG squares. */
export function QrCode({ value, className }: { readonly value: string; readonly className?: string }) {
  const { modules } = QRCode.create(value, { errorCorrectionLevel: "M" });
  const quiet = 4;
  const size = modules.size + quiet * 2;
  const squares = Array.from({ length: modules.size * modules.size }, (_, index) => ({
    row: Math.floor(index / modules.size),
    col: index % modules.size,
  }))
    .filter(({ row, col }) => modules.get(row, col) === 1)
    .map(({ row, col }) => `M${col + quiet} ${row + quiet}h1v1h-1z`)
    .join("");
  return (
    <svg
      viewBox={`0 0 ${size} ${size}`}
      className={cn("[shape-rendering:crispEdges]", className)}
      role="img"
      aria-label="QR code for your authenticator app"
    >
      <rect width={size} height={size} fill="#fff" />
      <path d={squares} fill="#000" />
    </svg>
  );
}

/** The secret of an `otpauth://` URI, for typing into an authenticator app by hand. */
export const totpSecret = (uri: string): string => new URL(uri).searchParams.get("secret") ?? "";

/** Backup codes, shown once: each signs in once instead of a code of the app. */
export function BackupCodes({ codes }: { readonly codes: ReadonlyArray<string> }) {
  return (
    <div className="grid gap-2">
      <ul
        className="grid grid-cols-2 gap-1 rounded-lg border bg-muted/40 p-3 font-mono text-sm"
        aria-label="Backup codes"
      >
        {codes.map((code) => (
          <li key={code}>{code}</li>
        ))}
      </ul>
      <p className="text-xs text-muted-foreground">
        Keep them somewhere safe, apart from your password: each one signs you in once if you lose your authenticator.
        They are not shown again.
      </p>
    </div>
  );
}
