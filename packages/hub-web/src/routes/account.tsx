import * as Session from "@agx-hub/domain/Session";
import { useMutation, useQuery } from "@tanstack/react-query";
import { createFileRoute } from "@tanstack/react-router";
import * as Match from "effect/Match";
import * as Schema from "effect/Schema";
import { KeyRound, ShieldCheck, Trash2 } from "lucide-react";
import { useState } from "react";
import * as Api from "#/api/Api.ts";
import * as Auth from "#/api/Auth.ts";
import { runtime } from "#/api/runtime.ts";
import type { TotpSetup } from "#/api/AuthClient.ts";
import { ConfirmDialog } from "#/components/confirm.tsx";
import { LoadAlert } from "#/components/errors.tsx";
import { filled, formSchema, submitHandler, useAppForm } from "#/components/form.tsx";
import { InfoTip } from "#/components/info-tip.tsx";
import { formatDate, PageHeader, pageTitle } from "#/components/page.tsx";
import { BackupCodes, newPasswordRules, passwordDescription, QrCode, totpSecret } from "#/components/password.tsx";
import { RouteDialog, useSearchDialogs } from "#/components/route-dialog.tsx";
import { Badge } from "#/components/ui/badge.tsx";
import { Button } from "#/components/ui/button.tsx";
import { Card, CardAction, CardContent, CardDescription, CardHeader, CardTitle } from "#/components/ui/card.tsx";
import {
  DialogBody,
  DialogCancel,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "#/components/ui/dialog.tsx";

const Dialog = Schema.Literals(["add-passkey", "password", "totp", "backup-codes", "disable-totp"]);
type Dialog = typeof Dialog.Type;

const AccountSearch = Schema.Struct({
  /** The open dialog: adding a passkey, changing the password, setting TOTP up, new backup codes, turning TOTP off. */
  dialog: Schema.optional(Dialog),
  /** The delete confirmation of this passkey is open. */
  passkey: Schema.optional(Schema.String),
});

export const Route = createFileRoute("/account")({
  head: () => ({ meta: [{ title: pageTitle("Account") }] }),
  validateSearch: Schema.toStandardSchemaV1(AccountSearch),
  component: Account,
});

function Account() {
  const dialogs = useSearchDialogs(AccountSearch);
  const search = dialogs.value;
  const me = useQuery(Api.me);
  const passkeys = useQuery(Api.passkeys);
  const security = useQuery(Api.security);
  const open = (dialog: Dialog) => dialogs.open({ dialog });
  const close = dialogs.close;

  return (
    <>
      <PageHeader title="Account" description={me.data === undefined ? undefined : me.data.user.email} />
      <div className="grid max-w-2xl gap-6">
        <Card>
          <CardHeader>
            <CardTitle className="flex items-center gap-1.5">
              <span>Passkeys</span>
              <InfoTip label="About passkeys">
                Sign in with a passkey on this device instead of your identity provider.
              </InfoTip>
            </CardTitle>
            <CardAction>
              <Button variant="outline" onClick={() => open("add-passkey")}>
                <KeyRound />
                Add passkey
              </Button>
            </CardAction>
          </CardHeader>
          <CardContent className="grid gap-2">
            {passkeys.data?.length === 0 ? <p className="text-sm text-muted-foreground">No passkeys yet.</p> : null}
            {(passkeys.data ?? []).map((passkey) => (
              <div key={passkey.id} className="flex items-center gap-3 rounded-lg border px-3 py-2 text-sm">
                <div className="flex-1">
                  <div className="font-medium">{passkey.name ?? "Passkey"}</div>
                  <div className="text-xs text-muted-foreground">Added {formatDate(passkey.createdAt)}</div>
                </div>
                <Button
                  size="icon-sm"
                  variant="ghost"
                  aria-label={`Delete ${passkey.name ?? "the passkey"} added ${formatDate(passkey.createdAt)}`}
                  title="Delete"
                  onClick={() => dialogs.open({ passkey: passkey.id })}
                >
                  <Trash2 />
                </Button>
              </div>
            ))}
            <LoadAlert query={passkeys} what="your passkeys" />
          </CardContent>
        </Card>
        <LoadAlert query={security} what="your sign-in settings" />
        {security.data === undefined ? null : security.data.hasPassword ? (
          <>
            <Card>
              <CardHeader>
                <CardTitle className="flex items-center gap-1.5">
                  <span>Password</span>
                  <InfoTip label="About password">Changing it signs you out everywhere else.</InfoTip>
                </CardTitle>
                <CardAction>
                  <Button variant="outline" onClick={() => open("password")}>
                    Change password
                  </Button>
                </CardAction>
              </CardHeader>
            </Card>
            <Card>
              <CardHeader>
                <CardTitle className="flex items-center gap-2">
                  <span>Two-factor authentication</span>
                  <InfoTip label="About two-factor authentication">
                    {security.data.twoFactorEnabled
                      ? "Signing in with your password asks for a code from your authenticator app, or a backup code."
                      : "Ask for a code from an authenticator app after your password, so a stolen password is not enough."}
                  </InfoTip>
                  {security.data.twoFactorEnabled ? (
                    <Badge variant="secondary">On</Badge>
                  ) : (
                    <Badge variant="outline">Off</Badge>
                  )}
                </CardTitle>
                <CardAction>
                  {security.data.twoFactorEnabled ? null : (
                    <Button onClick={() => open("totp")}>
                      <ShieldCheck />
                      Set up
                    </Button>
                  )}
                </CardAction>
              </CardHeader>
              {security.data.twoFactorEnabled ? (
                <CardContent className="flex flex-wrap gap-2">
                  <Button variant="outline" onClick={() => open("backup-codes")}>
                    New backup codes
                  </Button>
                  <Button variant="outline" onClick={() => open("disable-totp")}>
                    Turn off
                  </Button>
                </CardContent>
              ) : null}
            </Card>
          </>
        ) : (
          <Card>
            <CardHeader>
              <CardTitle>Password</CardTitle>
              <CardDescription>
                You sign in with your identity provider or a passkey; your account has no password, so it needs no
                second factor here.
              </CardDescription>
            </CardHeader>
          </Card>
        )}
      </div>
      <RouteDialog value={search.dialog} onClose={close} className="sm:max-w-md">
        {(dialog) =>
          Match.value(dialog).pipe(
            Match.when("add-passkey", () => <AddPasskey onDone={close} />),
            Match.when("password", () => <ChangePassword onDone={close} />),
            Match.when("totp", () => <SetUpTotp onDone={close} />),
            Match.when("backup-codes", () => <NewBackupCodes onDone={close} />),
            Match.when("disable-totp", () => <DisableTotp onDone={close} />),
            Match.exhaustive,
          )
        }
      </RouteDialog>
      <ConfirmDialog
        value={passkeys.data?.find((passkey) => passkey.id === search.passkey)}
        onClose={close}
        title={(passkey) => (passkey.name === null ? "Delete this passkey?" : `Delete the passkey ${passkey.name}?`)}
        description={() => "You can no longer sign in with it. This cannot be undone."}
        confirmLabel="Delete passkey"
        pendingLabel="Deleting…"
        errorTitle={() => "Could not delete the passkey"}
        onConfirm={(passkey) => runtime.runPromise(Auth.deletePasskey(passkey.id))}
        invalidates={[Api.keys.passkeys]}
      />
    </>
  );
}

/** What a new passkey is called before the user names it: the browser and system it is made on, e.g. "Chrome on Windows". */
const deviceName = (): string => {
  const agent = navigator.userAgent;
  const browser = /Edg\//.test(agent)
    ? "Edge"
    : /Firefox\//.test(agent)
      ? "Firefox"
      : /Chrome\//.test(agent)
        ? "Chrome"
        : /Safari\//.test(agent)
          ? "Safari"
          : undefined;
  const system = /iPhone|iPad/.test(agent)
    ? "iOS"
    : /Android/.test(agent)
      ? "Android"
      : /Mac OS X/.test(agent)
        ? "macOS"
        : /Windows/.test(agent)
          ? "Windows"
          : /Linux/.test(agent)
            ? "Linux"
            : undefined;
  return [browser, system].filter((part) => part !== undefined).join(" on ") || "Passkey";
};

const PasskeyForm = formSchema({ name: Schema.String }, (value) => [
  [["name"], value.name.trim().length > 0, "Name it, so you can tell it apart"],
]);

/** Names a new passkey, then makes it: the browser's prompt follows. */
function AddPasskey({ onDone }: { readonly onDone: () => void }) {
  const add = useMutation({
    mutationFn: (name: string) => runtime.runPromise(Auth.addPasskey(name)),
    meta: { error: { title: "Could not add the passkey" }, invalidates: [Api.keys.passkeys] },
    onSuccess: onDone,
  });
  const form = useAppForm({
    defaultValues: { name: deviceName() },
    validators: { onChange: PasskeyForm },
    onSubmit: ({ value }) =>
      add.mutateAsync(value.name.trim()).then(
        () => undefined,
        () => undefined,
      ),
  });
  return (
    <form className="contents" noValidate onSubmit={submitHandler(form)}>
      <DialogHeader description="Your browser asks where to keep it next.">
        <DialogTitle>Add a passkey</DialogTitle>
      </DialogHeader>
      <DialogBody>
        <form.AppField name="name">
          {(field) => <field.TextField label="Name" autoComplete="off" maxLength={100} autoFocus />}
        </form.AppField>
      </DialogBody>
      <DialogFooter>
        <DialogCancel />
        <form.AppForm>
          <form.SubmitButton pendingLabel="Waiting for your browser…">
            <KeyRound />
            Add passkey
          </form.SubmitButton>
        </form.AppForm>
      </DialogFooter>
    </form>
  );
}

const ChangePasswordForm = formSchema(
  { current: Schema.String, password: Schema.String, confirm: Schema.String },
  (value) => [
    [["current"], value.current.length > 0, "Enter your current password"],
    ...newPasswordRules(value.password, value.confirm),
  ],
);

function ChangePassword({ onDone }: { readonly onDone: () => void }) {
  const change = useMutation({
    meta: { error: { title: "Could not change your password" } },
    mutationFn: (values: typeof ChangePasswordForm.Type) =>
      runtime.runPromise(Auth.changePassword(values.current, values.password)),
    onSuccess: onDone,
  });
  const form = useAppForm({
    defaultValues: { current: "", password: "", confirm: "" },
    validators: { onChange: ChangePasswordForm },
    onSubmit: ({ value }) =>
      change.mutateAsync(value).then(
        () => undefined,
        () => undefined,
      ),
  });
  return (
    <form className="contents" noValidate onSubmit={submitHandler(form)}>
      <DialogHeader description="Your other sessions are signed out.">
        <DialogTitle>Change password</DialogTitle>
      </DialogHeader>
      <DialogBody>
        <form.AppField name="current">
          {(field) => <field.TextField label="Current password" type="password" autoComplete="current-password" />}
        </form.AppField>
        <form.AppField name="password">
          {(field) => (
            <field.TextField
              label="New password"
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
              label="Confirm new password"
              type="password"
              autoComplete="new-password"
              maxLength={Session.passwordLength.max}
            />
          )}
        </form.AppField>
      </DialogBody>
      <DialogFooter>
        <DialogCancel />
        <form.AppForm>
          <form.SubmitButton pendingLabel="Changing…">Change password</form.SubmitButton>
        </form.AppForm>
      </DialogFooter>
    </form>
  );
}

const PasswordForm = formSchema({ password: Schema.String }, (value) => [
  [["password"], value.password.length > 0, "Enter your password"],
]);

const CodeForm = formSchema({ code: Schema.String }, (value) => [
  [["code"], /^\d{6}$/.test(value.code.trim()), "Enter the six digits your authenticator app shows"],
]);

/** Asks for the password before a change to the second factor. */
function ConfirmPassword({
  submitLabel,
  onSubmit,
}: {
  readonly submitLabel: string;
  readonly onSubmit: (password: string) => Promise<void>;
}) {
  const form = useAppForm({
    defaultValues: { password: "" },
    validators: { onChange: PasswordForm },
    onSubmit: ({ value }) =>
      onSubmit(value.password).then(
        () => undefined,
        () => undefined,
      ),
  });
  return (
    <form className="contents" noValidate onSubmit={submitHandler(form)}>
      <DialogBody>
        <form.AppField name="password">
          {(field) => <field.TextField label="Password" type="password" autoComplete="current-password" autoFocus />}
        </form.AppField>
      </DialogBody>
      <DialogFooter>
        <form.AppForm>
          <form.SubmitButton pendingLabel="Checking…">{submitLabel}</form.SubmitButton>
        </form.AppForm>
      </DialogFooter>
    </form>
  );
}

/**
 * Setting TOTP up: the password, then the QR code and a code of the app to prove it took the secret, then the backup
 * codes. The secret and the codes are component state: shown once, never in a URL.
 */
function SetUpTotp({ onDone }: { readonly onDone: () => void }) {
  const [setup, setSetup] = useState<TotpSetup | undefined>(undefined);
  const [confirmed, setConfirmed] = useState(false);
  const start = useMutation({
    meta: { error: { title: "Could not go on" } },
    mutationFn: (password: string) => runtime.runPromise(Auth.enableTotp(password)),
    onSuccess: setSetup,
  });
  const confirm = useMutation({
    mutationFn: (code: string) => runtime.runPromise(Auth.confirmTotp(code.trim())),
    meta: { error: { title: "Could not turn two-factor authentication on" }, invalidates: [Api.keys.security] },
    onSuccess: () => setConfirmed(true),
  });
  const form = useAppForm({
    defaultValues: { code: "" },
    validators: { onChange: CodeForm },
    onSubmit: ({ value }) =>
      confirm.mutateAsync(value.code).then(
        () => undefined,
        () => undefined,
      ),
  });

  if (setup === undefined) {
    return (
      <div className="contents">
        <DialogHeader>
          <DialogTitle>Set up two-factor authentication</DialogTitle>
          <DialogDescription>Enter your password to start. You need an authenticator app.</DialogDescription>
        </DialogHeader>
        <ConfirmPassword
          submitLabel="Continue"
          onSubmit={(password) => start.mutateAsync(password).then(() => undefined)}
        />
      </div>
    );
  }
  if (confirmed) {
    return (
      <div className="contents">
        <DialogHeader>
          <DialogTitle>Two-factor authentication is on</DialogTitle>
          <DialogDescription>Save these backup codes now.</DialogDescription>
        </DialogHeader>
        <DialogBody>
          <BackupCodes codes={setup.backupCodes} />
        </DialogBody>
        <DialogFooter>
          <Button onClick={onDone}>Done</Button>
        </DialogFooter>
      </div>
    );
  }
  return (
    <form className="contents" noValidate onSubmit={submitHandler(form)}>
      <DialogHeader>
        <DialogTitle>Scan the QR code</DialogTitle>
        <DialogDescription>
          Scan it with your authenticator app, or enter the secret by hand, then type the code the app shows.
        </DialogDescription>
      </DialogHeader>
      <DialogBody>
        <QrCode value={setup.totpURI} className="mx-auto size-48 rounded-md" />
        <div className="grid gap-1 text-center">
          <span className="text-xs text-muted-foreground">Secret</span>
          <code className="font-mono text-sm break-all" data-testid="totp-secret">
            {totpSecret(setup.totpURI)}
          </code>
        </div>
        <form.AppField name="code">
          {(field) => <field.TextField label="Code" inputMode="numeric" autoComplete="one-time-code" maxLength={6} />}
        </form.AppField>
      </DialogBody>
      <DialogFooter>
        <DialogCancel />
        <form.AppForm>
          <form.SubmitButton pendingLabel="Verifying…">Turn on</form.SubmitButton>
        </form.AppForm>
      </DialogFooter>
    </form>
  );
}

function NewBackupCodes({ onDone }: { readonly onDone: () => void }) {
  const generate = useMutation({
    meta: { error: { title: "Could not go on" } },
    mutationFn: (password: string) => runtime.runPromise(Auth.regenerateBackupCodes(password)),
  });
  return (
    <div className="contents">
      <DialogHeader>
        <DialogTitle>New backup codes</DialogTitle>
        <DialogDescription>Your old backup codes stop working.</DialogDescription>
      </DialogHeader>
      {generate.data === undefined ? (
        <ConfirmPassword
          submitLabel="Create new codes"
          onSubmit={(password) => generate.mutateAsync(password).then(() => undefined)}
        />
      ) : (
        <>
          <DialogBody>
            <BackupCodes codes={generate.data} />
          </DialogBody>
          <DialogFooter>
            <Button onClick={onDone}>Done</Button>
          </DialogFooter>
        </>
      )}
    </div>
  );
}

const DisableForm = formSchema({ password: Schema.String, code: Schema.String }, (value) => [
  [["password"], value.password.length > 0, "Enter your password"],
  [["code"], filled(value.code), "Enter a code from your authenticator app, or a backup code"],
]);

function DisableTotp({ onDone }: { readonly onDone: () => void }) {
  const disable = useMutation({
    mutationFn: (values: typeof DisableForm.Type) => runtime.runPromise(Auth.disableTotp(values.password, values.code)),
    meta: { error: { title: "Could not turn two-factor authentication off" }, invalidates: [Api.keys.security] },
    onSuccess: onDone,
  });
  const form = useAppForm({
    defaultValues: { password: "", code: "" },
    validators: { onChange: DisableForm },
    onSubmit: ({ value }) =>
      disable.mutateAsync(value).then(
        () => undefined,
        () => undefined,
      ),
  });
  return (
    <form className="contents" noValidate onSubmit={submitHandler(form)}>
      <DialogHeader>
        <DialogTitle>Turn off two-factor authentication</DialogTitle>
        <DialogDescription>Signing in with your password will no longer ask for a code.</DialogDescription>
      </DialogHeader>
      <DialogBody>
        <form.AppField name="password">
          {(field) => <field.TextField label="Password" type="password" autoComplete="current-password" />}
        </form.AppField>
        <form.AppField name="code">
          {(field) => (
            <field.TextField
              label="Code"
              autoComplete="one-time-code"
              description="From your authenticator app, or a backup code."
            />
          )}
        </form.AppField>
      </DialogBody>
      <DialogFooter>
        <DialogCancel />
        <form.AppForm>
          <form.SubmitButton variant="destructive" pendingLabel="Turning off…">
            Turn off
          </form.SubmitButton>
        </form.AppForm>
      </DialogFooter>
    </form>
  );
}
