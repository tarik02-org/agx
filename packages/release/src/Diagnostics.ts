import * as Cause from "effect/Cause";
import * as Match from "effect/Match";
import * as Schema from "effect/Schema";
import * as Process from "./Process.ts";
import * as Responses from "./Responses.ts";

/**
 * What failures keep out of their message on purpose, for the logs: what a command wrote to standard error, what a
 * server answered with. A CI run that failed shows them, so it can be understood without running it again.
 */

const Detailed = Schema.Union([Process.ProcessExitError, Responses.UnexpectedStatus, Responses.Unprocessable]);
const isDetailed = Schema.is(Detailed);

const describe = (error: typeof Detailed.Type): ReadonlyArray<string> =>
  Match.valueTags(error, {
    ProcessExitError: ({ executable, stderr }) =>
      stderr === undefined || stderr === "" ? [] : [`${executable} wrote to standard error:\n${stderr}`],
    UnexpectedStatus: ({ method, url, body }) => (body === "" ? [] : [`${method} ${url} answered:\n${body}`]),
    Unprocessable: ({ method, url, body }) => (body === "" ? [] : [`${method} ${url} answered:\n${body}`]),
  });

/** The details of a failure, if it has any. */
export const of = <E>(error: E): ReadonlyArray<string> => (isDetailed(error) ? describe(error) : []);

/** The details of every failure in `cause`. */
export const ofCause = <E>(cause: Cause.Cause<E>): ReadonlyArray<string> =>
  cause.reasons.filter(Cause.isFailReason).flatMap((reason) => of(reason.error));
