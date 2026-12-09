import * as Credential from "@agx-hub/domain/Credential";
import type * as Resource from "@agx-hub/domain/Resource";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import * as Data from "effect/Data";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { CircleAlert, ExternalLink, Loader2, LogIn, RotateCw, X } from "lucide-react";
import { useEffect, useEffectEvent, useRef, useState } from "react";
import * as Api from "#/api/Api.ts";
import { filled, formSchema, useAppForm, submitHandler } from "#/components/form.tsx";
import { RouteDialog } from "#/components/route-dialog.tsx";
import { Alert, AlertAction, AlertDescription, AlertTitle } from "#/components/ui/alert.tsx";
import { Button, buttonVariants } from "#/components/ui/button.tsx";
import { DialogBody, DialogDescription, DialogHeader, DialogTitle } from "#/components/ui/dialog.tsx";
import { toasts } from "#/components/ui/toast.tsx";
import { cn } from "#/lib/utils.ts";

/** What a connection change affects: the connections, their credentials, and every server's tools. */
export const connectionChanges = [Api.keys.connections, Api.keys.credentials, Api.keys.serverTools];

/** Whose credential a sign-in signs in: one of the user's connections to a server, or a shared credential. */
export type SignInTarget = Data.TaggedEnum<{
  Connection: { readonly resourceId: Resource.ResourceId; readonly connection: string };
  Credential: { readonly credentialId: Credential.CredentialId };
}>;
export const SignInTarget = Data.taggedEnum<SignInTarget>();

/** A sign-in to start: whose credential, with which OAuth method (`Resource.methodKey`), and how agx hub starts it. */
export interface SignInRequest {
  readonly target: SignInTarget;
  readonly method?: string | undefined;
  /** Where the provider sends the browser back: a `loopback` sign-in goes through the paste dialog, with no popup. */
  readonly redirect: Resource.OAuthRedirect;
  readonly authorize: () => Promise<Credential.Authorization>;
}

/** How long a page waits for a sign-in it opened in another window. */
const waitFor = Duration.minutes(10);
/** How often, while it waits, it looks whether the credential changed, in case the callback's message never comes. */
const pollEvery = 3000;
const popupSize = { width: 520, height: 720 };

const decodeEnded = Schema.decodeUnknownOption(Credential.SignInEnded);

/** How it ended. */
type Outcome = Data.TaggedEnum<{
  SignedIn: { readonly name: string };
  Failed: { readonly message: string };
}>;
const Outcome = Data.taggedEnum<Outcome>();

type Phase = Data.TaggedEnum<{
  Idle: Record<never, never>;
  Waiting: {
    readonly request: SignInRequest;
    readonly url: string;
    /** The OAuth `state` in `url`, which the callback page announces back. */
    readonly state: string | null;
    /** The browser refused the popup: the user opens `url` from a link. */
    readonly blocked: boolean;
    /** The credential's `updatedAt` once the sign-in started; a change means it ended. */
    readonly baseline: number | undefined;
  };
  Ended: { readonly request: SignInRequest; readonly outcome: Outcome };
}>;
const Phase = Data.taggedEnum<Phase>();
const idle = Phase.Idle();

const updatedAt = (credential: Credential.Credential | undefined) =>
  credential === undefined ? undefined : DateTime.toEpochMillis(credential.updatedAt);

const credentialOf = (
  target: SignInTarget,
  servers: ReadonlyArray<Credential.ServerConnections> | undefined,
  credentials: ReadonlyArray<Credential.Credential> | undefined,
) =>
  SignInTarget.$match(target, {
    Connection: ({ resourceId, connection }) =>
      servers
        ?.find((server) => server.resourceId === resourceId)
        ?.connections.find((candidate) => candidate.name === connection)?.credential,
    Credential: ({ credentialId }) => credentials?.find((candidate) => candidate.id === credentialId),
  });

/**
 * Opens an empty popup centred on this window, synchronously in the click, so the browser lets it open; it is pointed
 * at the provider once agx hub answers the authorization URL. `null` when the browser blocks it.
 */
const openPopup = (): Window | null => {
  const left = Math.round(window.screenX + (window.outerWidth - popupSize.width) / 2);
  const top = Math.round(window.screenY + (window.outerHeight - popupSize.height) / 2);
  const popup = window.open(
    "",
    "_blank",
    `popup,width=${popupSize.width},height=${popupSize.height},left=${left},top=${top}`,
  );
  if (popup !== null) {
    // The provider's pages run in it: they get no handle on this page. The window stays closable by script.
    popup.opener = null;
    popup.document.title = "Signing in…";
  }
  return popup;
};

/**
 * OAuth sign-ins started from one place, one at a time, each in a window of its own. A `hub` redirect opens the
 * provider in a popup (or, when the browser blocks it, from a link the status shows) and waits: for agx hub's callback
 * page to announce how it ended (`Credential.signInChannel`, matched by the OAuth `state`), else for the credential to
 * change (looked at every few seconds and when this window gets focus), for at most ten minutes or until cancelled.
 * A `loopback` redirect is kept as `loopback` for the paste dialog (`LoopbackDialog`) until `closeLoopback`. Show its
 * state with `SignInStatus`. Keep it where it outlives the button that started it: a first sign-in makes the
 * connection, which then shows in its own row. `onDone` runs once one signed in, after what it changed is refreshed.
 */
export function useSignIn({ onDone = () => undefined }: { readonly onDone?: (() => void) | undefined } = {}) {
  const queryClient = useQueryClient();
  const popup = useRef<Window | null>(null);
  const [phase, setPhase] = useState<Phase>(idle);
  const waiting = Phase.$is("Waiting")(phase) ? phase : undefined;

  const fresh = (target: SignInTarget): Promise<Credential.Credential | undefined> =>
    SignInTarget.$match(target, {
      Connection: () =>
        queryClient
          .fetchQuery({ ...Api.connections, staleTime: 0 })
          .then((servers) => credentialOf(target, servers, undefined)),
      Credential: () =>
        queryClient
          .fetchQuery({ ...Api.credentials, staleTime: 0 })
          .then((all) => credentialOf(target, undefined, all)),
    });

  const closePopup = () => {
    popup.current?.close();
    popup.current = null;
  };

  const mutation = useMutation({
    meta: { error: { title: "Could not start signing in" } },
    mutationFn: (request: SignInRequest) =>
      request
        .authorize()
        .then((authorization) =>
          fresh(request.target).then((current) => ({ authorization, baseline: updatedAt(current) })),
        ),
    onSuccess: ({ authorization, baseline }, request) => {
      if (authorization.redirect !== "hub") {
        closePopup();
        return;
      }
      const url = authorization.authorizationUrl;
      const opened = popup.current !== null && !popup.current.closed;
      if (opened) {
        popup.current?.location.replace(url);
      }
      setPhase(
        Phase.Waiting({
          request,
          url,
          state: URL.canParse(url) ? new URL(url).searchParams.get("state") : null,
          blocked: !opened,
          baseline,
        }),
      );
    },
    onError: closePopup,
  });

  const end = (request: SignInRequest, outcome: Outcome) => {
    closePopup();
    // Signing in is told in a toast, which outlives the row; a failure stays in the row, with Try again.
    if (Outcome.$is("SignedIn")(outcome)) {
      setPhase(idle);
      mutation.reset();
      toasts.add({
        title: "Signed in",
        description: `agx hub reaches ${outcome.name} with it now.`,
        data: { tone: "success" },
      });
    } else {
      setPhase(Phase.Ended({ request, outcome }));
    }
    void Promise.all(connectionChanges.map((queryKey) => queryClient.invalidateQueries({ queryKey }))).then(() => {
      if (Outcome.$is("SignedIn")(outcome)) {
        onDone();
      }
    });
  };
  // The listeners below outlive renders; they use the latest `end` (and `onDone`) and `fresh`.
  const ending = useEffectEvent(end);
  const latest = useEffectEvent(fresh);

  useEffect(() => {
    if (waiting === undefined) {
      return undefined;
    }
    const { request, state, baseline } = waiting;
    let over = false;
    const finish = (outcome: Outcome) => {
      if (!over) {
        over = true;
        ending(request, outcome);
      }
    };
    const channel = new BroadcastChannel(Credential.signInChannel);
    channel.addEventListener("message", (event) => {
      const ended = decodeEnded(event.data);
      if (Option.isSome(ended) && ended.value.state !== null && ended.value.state === state) {
        finish(
          Credential.SignInEnded.match(ended.value, {
            SignedIn: ({ name }) => Outcome.SignedIn({ name }),
            SignInFailed: ({ message }) => Outcome.Failed({ message }),
          }),
        );
      }
    });
    // The fallback: the credential changed since the sign-in started, so it ended, whether or not the message came.
    const look = () =>
      latest(request.target).then(
        (credential) => {
          const oauth = credential?.oauth ?? null;
          if (credential === undefined || oauth === null || updatedAt(credential) === baseline) {
            return;
          }
          if (oauth.lastError !== null) {
            finish(Outcome.Failed({ message: oauth.lastError }));
          } else if (oauth.connected) {
            finish(Outcome.SignedIn({ name: credential.name }));
          }
        },
        () => undefined,
      );
    const onFocus = () => void look();
    window.addEventListener("focus", onFocus);
    const fiber = Api.runtime.runFork(
      Effect.promise(look).pipe(
        Effect.delay(pollEvery),
        Effect.forever,
        Effect.timeoutOrElse({
          duration: waitFor,
          orElse: () =>
            Effect.sync(() =>
              finish(Outcome.Failed({ message: "No answer from the sign-in window after 10 minutes." })),
            ),
        }),
      ),
    );
    return () => {
      over = true;
      channel.close();
      window.removeEventListener("focus", onFocus);
      void Api.runtime.runFork(Fiber.interrupt(fiber));
    };
  }, [waiting]);

  const start = (next: SignInRequest) => {
    closePopup();
    popup.current = next.redirect === "hub" ? openPopup() : null;
    setPhase(idle);
    mutation.mutate(next);
  };
  const shown = Phase.$is("Idle")(phase) ? mutation.variables : phase.request;
  const loopback = mutation.data?.authorization.redirect === "loopback" ? mutation.data.authorization : undefined;
  return {
    phase,
    /** The sign-in being started, waited for or that ended, whose status shows. */
    request: shown,
    /** Starting, or waiting for the other window. */
    busy: mutation.isPending || waiting !== undefined,
    /** Waiting for the other window. */
    waiting: waiting !== undefined,
    /** Starts signing in; call it in the click itself, which the popup needs. */
    start,
    retry: () => {
      if (shown !== undefined) {
        start(shown);
      }
    },
    cancel: () => {
      closePopup();
      setPhase(idle);
      mutation.reset();
    },
    dismiss: () => {
      setPhase(idle);
      mutation.reset();
    },
    loopback,
    closeLoopback: () => mutation.reset(),
    loopbackDone: (signedIn: Credential.Credential) => {
      if (mutation.variables !== undefined) {
        end(mutation.variables, Outcome.SignedIn({ name: signedIn.name }));
      }
    },
  };
}

export type SignIn = ReturnType<typeof useSignIn>;

/**
 * Signs in, or in again, with `start`; shows it is busy while `mine` is the sign-in being started or waited for, and
 * is disabled while any other is.
 */
export function SignInButton({
  signIn,
  mine,
  again,
  label = "Sign in",
  variant = again ? "outline" : "default",
  size = "sm",
  onClick,
}: {
  readonly signIn: SignIn;
  readonly mine: boolean;
  /** Signed in already: it reads "Sign in again". */
  readonly again: boolean;
  readonly label?: string;
  readonly variant?: "default" | "outline";
  readonly size?: "xs" | "sm";
  readonly onClick: () => void;
}) {
  return (
    <Button type="button" size={size} variant={variant} disabled={signIn.busy} onClick={onClick}>
      {mine && signIn.busy ? <Loader2 className="animate-spin" /> : <LogIn />}
      {mine && signIn.waiting ? "Signing in…" : again ? "Sign in again" : label}
    </Button>
  );
}

/**
 * Where a sign-in `useSignIn` started stands, as a line inside the row that started it: the wait for the other window
 * (with the link to open it again, or at all when the popup was blocked, and Cancel) and that it signed in; why it
 * could not start or failed is an alert, with Try again. Also the loopback paste dialog.
 */
export function SignInStatus({ signIn, className }: { readonly signIn: SignIn; readonly className?: string }) {
  const line = cn("flex flex-wrap items-center gap-x-2 gap-y-1 text-sm", className);
  const shown = Phase.$match(signIn.phase, {
    Idle: () => null,
    Waiting: ({ blocked, url }) => (
      <div role="status" className={line}>
        <Loader2 className="size-4 shrink-0 animate-spin text-muted-foreground" />
        <span className="text-muted-foreground">
          {blocked ? "Your browser blocked the sign-in window." : "Waiting for the sign-in window…"}
        </span>
        <a
          className={cn(buttonVariants({ size: "xs", variant: blocked ? "default" : "ghost" }))}
          href={url}
          target="_blank"
          rel="noopener noreferrer"
        >
          <ExternalLink />
          {blocked ? "Open sign-in" : "Open it again"}
        </a>
        <Button size="xs" variant="ghost" onClick={signIn.cancel}>
          Cancel
        </Button>
      </div>
    ),
    Ended: ({ outcome }) =>
      Outcome.$match(outcome, {
        SignedIn: () => null,
        Failed: ({ message }) => (
          <Alert variant="destructive" className={className}>
            <CircleAlert />
            <AlertTitle>Signing in failed</AlertTitle>
            <AlertDescription className="grid gap-2">
              <span>{message}</span>
              <span>
                <Button size="sm" variant="outline" onClick={signIn.retry}>
                  <RotateCw />
                  Try again
                </Button>
              </span>
            </AlertDescription>
            <AlertAction>
              <Button size="icon-sm" variant="ghost" aria-label="Dismiss" onClick={signIn.dismiss}>
                <X />
              </Button>
            </AlertAction>
          </Alert>
        ),
      }),
  });
  return (
    <>
      {shown}
      <LoopbackDialog authorization={signIn.loopback} onClose={signIn.closeLoopback} onDone={signIn.loopbackDone} />
    </>
  );
}

const PasteForm = formSchema({ url: Schema.String }, (value) => [
  [["url"], filled(value.url), "Paste the address the provider sent you to"],
]);

/**
 * The loopback sign-in: the provider only redirects to `http://localhost:<port>/callback`, which nothing serves. The
 * user signs in in a new tab, lets that tab fail to load, and pastes its address here; agx hub checks the `state` in it
 * and exchanges the `code` with the PKCE verifier it kept. The dialog is not in the URL: the sign-in it continues
 * only lives in this page.
 */
export function LoopbackDialog({
  authorization,
  onClose,
  onDone,
}: {
  readonly authorization: Credential.Authorization | undefined;
  readonly onClose: () => void;
  readonly onDone: (credential: Credential.Credential) => void;
}) {
  return (
    <RouteDialog value={authorization} onClose={onClose} className="sm:max-w-xl">
      {(shown) => <LoopbackSteps authorization={shown} onClose={onClose} onDone={onDone} />}
    </RouteDialog>
  );
}

function LoopbackSteps({
  authorization,
  onClose,
  onDone,
}: {
  readonly authorization: Credential.Authorization;
  readonly onClose: () => void;
  readonly onDone: (credential: Credential.Credential) => void;
}) {
  const complete = useMutation({
    meta: { error: { title: "Could not finish signing in" } },
    mutationFn: (url: string) => Api.run((api) => api.upstreamSignIns.complete({ payload: { url } })),
  });
  const form = useAppForm({
    defaultValues: { url: "" },
    validators: { onChange: PasteForm },
    onSubmit: ({ value }) =>
      complete.mutateAsync(value.url.trim()).then(
        (credential) => {
          onDone(credential);
          onClose();
        },
        () => undefined,
      ),
  });
  return (
    <>
      <DialogHeader>
        <DialogTitle>Sign in, then paste the address</DialogTitle>
        <DialogDescription>
          This provider only sends you back to <span className="font-mono">{authorization.redirectUri}</span>, which
          your browser will fail to load. That is expected.
        </DialogDescription>
      </DialogHeader>
      <DialogBody>
        <ol className="grid list-decimal gap-3 pl-5 text-sm">
          <li>
            <a
              className="inline-flex items-center gap-1 font-medium underline underline-offset-4"
              href={authorization.authorizationUrl}
              target="_blank"
              rel="noreferrer"
            >
              Open the sign-in page
              <ExternalLink className="size-3.5" />
            </a>{" "}
            and sign in.
          </li>
          <li>When the tab shows that the page cannot be reached, copy the whole address from its address bar.</li>
          <li>
            <form className="grid gap-2" noValidate onSubmit={submitHandler(form)}>
              <form.AppField name="url">
                {(field) => (
                  <field.TextField
                    label="Paste it here"
                    inputClassName="font-mono"
                    placeholder={`${authorization.redirectUri}?code=…&state=…`}
                  />
                )}
              </form.AppField>
              <form.AppForm>
                <form.SubmitButton className="w-fit" pendingLabel="Finishing…">
                  Finish signing in
                </form.SubmitButton>
              </form.AppForm>
            </form>
          </li>
        </ol>
      </DialogBody>
    </>
  );
}
