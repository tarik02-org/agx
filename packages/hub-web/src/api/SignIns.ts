/**
 * Waiting for an OAuth sign-in the app opened in another window: for agx hub's callback page to announce how it ended
 * (`Credential.signInChannel`, matched by the OAuth `state`), else for the credential to change (looked at every few
 * seconds and when this window gets focus), for at most ten minutes.
 */
import * as Credential from "@agx-hub/domain/Credential";
import type * as Resource from "@agx-hub/domain/Resource";
import type { QueryClient } from "@tanstack/react-query";
import * as Data from "effect/Data";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Filter from "effect/Filter";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as Api from "./Api.ts";

/** Whose credential a sign-in signs in: one of the user's connections to a server, or a shared credential. */
export type SignInTarget = Data.TaggedEnum<{
  Connection: { readonly resourceId: Resource.ResourceId; readonly connection: string };
  Credential: { readonly credentialId: Credential.CredentialId };
}>;
export const SignInTarget = Data.taggedEnum<SignInTarget>();

/** How a sign-in ended. */
export type Outcome = Data.TaggedEnum<{
  SignedIn: { readonly name: string };
  Failed: { readonly message: string };
}>;
export const Outcome = Data.taggedEnum<Outcome>();

/** How long a page waits for a sign-in it opened in another window. */
const waitFor = Duration.minutes(10);
/** How often, while it waits, it looks whether the credential changed, in case the callback's message never comes. */
const pollEvery = Duration.seconds(3);

const timedOut = Outcome.Failed({ message: "No answer from the sign-in window after 10 minutes." });

const decodeEnded = Schema.decodeUnknownOption(Credential.SignInEnded);

/** When the credential last changed; a sign-in that ended changed it. */
export const updatedAt = (credential: Credential.Credential | undefined): number | undefined =>
  credential === undefined ? undefined : DateTime.toEpochMillis(credential.updatedAt);

/** The target's credential as agx hub has it now, fetched anew (which refreshes the page's lists with it). */
export const fetchCredential = (
  queryClient: QueryClient,
  target: SignInTarget,
): Promise<Credential.Credential | undefined> =>
  SignInTarget.$match(target, {
    Connection: ({ resourceId, connection }) =>
      queryClient
        .fetchQuery({ ...Api.connections, staleTime: 0 })
        .then(
          (servers) =>
            servers
              .find((server) => server.resourceId === resourceId)
              ?.connections.find((candidate) => candidate.name === connection)?.credential,
        ),
    Credential: ({ credentialId }) =>
      queryClient
        .fetchQuery({ ...Api.credentials, staleTime: 0 })
        .then((all) => all.find((candidate) => candidate.id === credentialId)),
  });

/** How the sign-in ended, if the credential changed since it started (`baseline`). */
const outcomeOf = (
  credential: Credential.Credential | undefined,
  baseline: number | undefined,
): Option.Option<Outcome> => {
  const oauth = credential?.oauth ?? null;
  if (credential === undefined || oauth === null || updatedAt(credential) === baseline) {
    return Option.none();
  }
  if (oauth.lastError !== null) {
    return Option.some(Outcome.Failed({ message: oauth.lastError }));
  }
  return oauth.connected ? Option.some(Outcome.SignedIn({ name: credential.name })) : Option.none();
};

/** Looking at the credential failed: agx hub could not be reached, or answered with an error. */
class CredentialLookFailed extends Schema.TaggedError<CredentialLookFailed>()("CredentialLookFailed", {
  // What TanStack Query's fetch rejected with: the boundary, where nothing narrower is known.
  cause: Schema.Defect(),
}) {}

/**
 * What the callback pages announce on `Credential.signInChannel`, as long as it is listened to; a message that does
 * not decode is not one of theirs.
 */
const announcements = Stream.callback<Credential.SignInEnded>((queue) =>
  Effect.acquireRelease(
    Effect.sync(() => {
      const channel = new BroadcastChannel(Credential.signInChannel);
      channel.addEventListener("message", (event) => {
        const ended = decodeEnded(event.data);
        if (Option.isSome(ended)) {
          Queue.offerUnsafe(queue, ended.value);
        }
      });
      return channel;
    }),
    (channel) => Effect.sync(() => channel.close()),
  ),
);

/**
 * Waits for the sign-in of `target` started in another window to end: the callback page's announcement for its OAuth
 * `state`, else a change of its credential since `baseline`. A look that fails finds nothing; the next one looks again.
 */
export const awaitSignIn = Effect.fn("SignIns.awaitSignIn")(function* (options: {
  readonly queryClient: QueryClient;
  readonly target: SignInTarget;
  readonly state: string | null;
  readonly baseline: number | undefined;
}) {
  const { queryClient, target, state, baseline } = options;
  const announced = announcements.pipe(
    Stream.filterMap(
      Filter.fromPredicateOption((ended: Credential.SignInEnded) =>
        ended.state !== null && ended.state === state
          ? Option.some(
              Credential.SignInEnded.match(ended, {
                SignedIn: ({ name }) => Outcome.SignedIn({ name }),
                SignInFailed: ({ message }) => Outcome.Failed({ message }),
              }),
            )
          : Option.none(),
      ),
    ),
  );
  const changed = Stream.merge(
    Stream.tick(pollEvery).pipe(Stream.drop(1)),
    Stream.fromEventListener(window, "focus"),
  ).pipe(
    Stream.mapEffect(() =>
      Effect.option(
        Effect.tryPromise({
          try: () => fetchCredential(queryClient, target),
          catch: (cause) => new CredentialLookFailed({ cause }),
        }),
      ),
    ),
    Stream.filterMap(Filter.fromPredicateOption(Option.flatMap((credential) => outcomeOf(credential, baseline)))),
  );
  // Both streams go on until an outcome; only the wait running out ends it without one.
  const first = yield* Stream.merge(announced, changed).pipe(
    Stream.runHead,
    Effect.timeoutOrElse({ duration: waitFor, orElse: () => Effect.succeedNone }),
  );
  return Option.getOrElse(first, () => timedOut);
});
