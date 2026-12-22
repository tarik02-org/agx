import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { CircleAlert, RotateCw } from "lucide-react";
import type { ReactNode } from "react";
import { Alert, AlertAction, AlertDescription, AlertTitle } from "#/components/ui/alert.tsx";
import { Button } from "#/components/ui/button.tsx";
import type { toasts } from "#/components/ui/toast.tsx";
import { cn } from "cn";

/** A failure of the HTTP transport itself: the browser never got an answer it could read. */
const Unreachable = Schema.TaggedStruct("HttpClientError", {
  reason: Schema.TaggedStruct("TransportError", {}),
});
const isUnreachable = Schema.is(Unreachable);

/** Any other HTTP client failure: an answer that is not one the API declares, such as a proxy's 502. */
const HttpFailure = Schema.TaggedStruct("HttpClientError", {});
const isHttpFailure = Schema.is(HttpFailure);

/** An answer whose body does not match the API's schema. */
const Undecodable = Schema.TaggedStruct("SchemaError", {});
const isUndecodable = Schema.is(Undecodable);

/** What the auth client's errors carry for the user: Better Auth's description, apart from the error's own message. */
const AuthFailure = Schema.TaggedStruct("AuthClientError", { description: Schema.NonEmptyString });
const isAuthFailure = Schema.is(AuthFailure);

/** What the API's typed errors carry for the user. */
const Described = Schema.Struct({ message: Schema.NonEmptyString });

/** The API's typed errors that carry fields instead of a message: the text for each is written here. */
const Fielded = Schema.TaggedUnion({
  ResourceNotFound: { resourceId: Schema.String },
  InstructionVersionNotFound: { resourceId: Schema.String, version: Schema.Int },
  ResourceIdTaken: { resourceId: Schema.String },
  ResourceKindChanged: { resourceId: Schema.String, kind: Schema.String },
  BundleNotFound: { bundleId: Schema.String },
  BundleIdTaken: { bundleId: Schema.String },
  BundleCycle: { path: Schema.Array(Schema.String) },
  TeamNotFound: { teamId: Schema.String },
  ClientNotFound: { clientId: Schema.String },
  CapturedNotFound: { id: Schema.String },
  ClientNameTaken: { clientName: Schema.String },
  RuleNotFound: { ruleId: Schema.String },
  SkillSourceNotFound: { sourceId: Schema.String },
  SkillSourceIdTaken: { sourceId: Schema.String },
  SkillSourceInUse: { sourceId: Schema.String, resourceIds: Schema.Array(Schema.String) },
  SkillVersionNotFound: { sourceId: Schema.String },
  SkillFileNotFound: { path: Schema.String },
  CredentialNotFound: { credentialId: Schema.String },
  ApprovalNotFound: { approvalId: Schema.String },
  MemberNotFound: { memberId: Schema.String },
  InvitationNotFound: { invitationId: Schema.String },
});

const fieldedMessage = (error: typeof Fielded.Type): string =>
  Fielded.match(error, {
    ResourceNotFound: (e) => `Resource ${e.resourceId} does not exist (any more)`,
    InstructionVersionNotFound: () => "That instruction version does not exist (any more)",
    ResourceIdTaken: (e) => `A resource with ID ${e.resourceId} already exists`,
    ResourceKindChanged: (e) => `Resource ${e.resourceId} is a ${e.kind}; its kind cannot change`,
    BundleNotFound: (e) => `Bundle ${e.bundleId} does not exist (any more)`,
    BundleIdTaken: (e) => `A bundle with ID ${e.bundleId} already exists`,
    BundleCycle: (e) => `Bundles may not include themselves: ${e.path.join(" → ")}`,
    TeamNotFound: () => "That team does not exist (any more)",
    ClientNotFound: () => "That client does not exist (any more)",
    CapturedNotFound: () => "That captured prompt does not exist (any more)",
    ClientNameTaken: (e) => `You already have a client named ${e.clientName}`,
    RuleNotFound: () => "That rule does not exist (any more)",
    SkillSourceNotFound: (e) => `Skill source ${e.sourceId} does not exist (any more)`,
    SkillSourceIdTaken: (e) => `A skill source with ID ${e.sourceId} already exists`,
    SkillSourceInUse: (e) => `Skill resources still use this source: ${e.resourceIds.join(", ")}`,
    SkillVersionNotFound: () => "That skill version does not exist (any more)",
    SkillFileNotFound: (e) => `The skill has no file ${e.path}`,
    CredentialNotFound: () => "That credential does not exist (any more)",
    ApprovalNotFound: () => "That approval does not exist (any more)",
    MemberNotFound: () => "That person is not a member of the organization (any more)",
    InvitationNotFound: () => "That invitation does not exist (any more)",
  });

/** What a failed call can be, as far as the user is told: everything else is "something went wrong". */
const Failure = Schema.Union([Unreachable, HttpFailure, Undecodable, Fielded, AuthFailure, Described]);
type Failure = typeof Failure.Type;

/** A failed call (a query's or mutation's `error`), parsed; `None` for one it does not know. */
export const decodeFailure = Schema.decodeUnknownOption(Failure);

const Tagged = Schema.Struct({ _tag: Schema.String });
const isTagged = Schema.is(Tagged);

/** The `_tag` of a typed failure, to put it on the form field it is about. */
export const failureTag = (failure: Option.Option<Failure>): string | undefined =>
  Option.getOrUndefined(
    Option.flatMap(failure, (known) => (isTagged(known) ? Option.some(known._tag) : Option.none())),
  );

const isFielded = Schema.is(Fielded);

/** A failed call's message for the user: the API's typed errors in words, transport failures as such. */
export const failureMessage = (failure: Option.Option<Failure>): string =>
  Option.match(failure, {
    onNone: () => "Something went wrong.",
    onSome: (known) =>
      isUnreachable(known)
        ? "agx hub could not be reached. Check your connection, or whether the server is running."
        : isHttpFailure(known)
          ? "agx hub did not answer properly; it may be down or restarting. Try again in a moment."
          : isUndecodable(known)
            ? "The server answered with something this page did not expect. Reload it, then try again."
            : isFielded(known)
              ? fieldedMessage(known)
              : isAuthFailure(known)
                ? known.description
                : "message" in known
                  ? known.message
                  : "Something went wrong.",
  });

/** A browser prompt the user closed (`AuthCancelled`): no failure to tell. */
const Cancelled = Schema.TaggedStruct("AuthCancelled", {});
const isCancelled = Schema.is(Cancelled);

/**
 * A failed load or a failed change, as a destructive alert: what failed (`title`), why (from the error) and, where
 * trying again can help, a retry button. Renders nothing while there is no error.
 */
export function ErrorAlert({
  error,
  title,
  onRetry,
  className,
  children,
}: {
  readonly error: unknown;
  readonly title: string;
  readonly onRetry?: (() => void) | undefined;
  readonly className?: string | undefined;
  /** Shown under the message, e.g. what to do next. */
  readonly children?: ReactNode;
}) {
  if (error === null || error === undefined || isCancelled(error)) {
    return null;
  }
  return (
    <Alert variant="destructive" className={cn(className)}>
      <CircleAlert />
      <AlertTitle>{title}</AlertTitle>
      <AlertDescription>
        {failureMessage(decodeFailure(error))}
        {children}
      </AlertDescription>
      {onRetry === undefined ? null : (
        <AlertAction>
          <Button size="sm" variant="outline" onClick={onRetry}>
            <RotateCw />
            Retry
          </Button>
        </AlertAction>
      )}
    </Alert>
  );
}

/** How a failed action ended: a prompt the user closed, or a failure. */
const ActionOutcome = Schema.Union([Cancelled, Failure]);
type ActionOutcome = typeof ActionOutcome.Type;
const isFailure = Schema.is(Failure);

/** A failed action's error (a mutation's), parsed; `None` for one it does not know. */
export const decodeActionOutcome = Schema.decodeUnknownOption(ActionOutcome);

/** Which form field each typed failure is about, by its `_tag`: the form shows it on that field, not in a toast. */
export type ServerFields = Readonly<Partial<Record<string, string>>>;

/**
 * How a mutation tells its failure (`meta.error`): what failed (`title`, or made from what the mutation was given),
 * and the failures a form field shows instead.
 */
export interface ActionFailure {
  // `never`: any mutation's own variables type fits; only the mutation cache calls it, with that mutation's variables.
  readonly title: string | ((variables: never) => string);
  readonly fields?: ServerFields | undefined;
}

/**
 * The toast telling a failed action (what a button started): one the user dismisses, not an alert in the page's
 * layout, which would move under them. `None` for a browser prompt the user closed (a passkey's), which is no failure,
 * and for a failure a form field shows (`fields`).
 */
export const failureToast = (
  outcome: Option.Option<ActionOutcome>,
  title: string,
  fields: ServerFields = {},
): Option.Option<Parameters<typeof toasts.add>[0]> => {
  if (Option.isSome(outcome) && isCancelled(outcome.value)) {
    return Option.none();
  }
  const failure = Option.filter(outcome, isFailure);
  const tag = failureTag(failure);
  return tag !== undefined && fields[tag] !== undefined
    ? Option.none()
    : Option.some({ title, description: failureMessage(failure), timeout: 0, data: { tone: "error" } });
};

/** A query's load failure as an alert with a retry; `what` names the data, as in "Could not load {what}". */
export function LoadAlert({
  query,
  what,
  className,
}: {
  readonly query: { readonly error: unknown; readonly refetch: () => void; readonly isFetching: boolean };
  readonly what: string;
  readonly className?: string | undefined;
}) {
  return (
    <ErrorAlert
      error={query.isFetching ? null : query.error}
      title={`Could not load ${what}`}
      onRetry={() => query.refetch()}
      className={className}
    />
  );
}
