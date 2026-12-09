import {
  Code,
  ConnectError,
  createClient,
  type CallOptions,
  type Transport,
} from "@connectrpc/connect";
import { createConnectTransport } from "@connectrpc/connect-web";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import { LaunchService, ResourceService } from "../gen/agx/v1/agx_pb.ts";
import { AgxClient } from "./AgxClient.ts";
import type { AttachInput, PrepareInput, ResolveInput } from "./AgxClient.ts";
import { DaemonError, EndState } from "./error.ts";
import type { Discovery, LifecycleToken } from "./schema.ts";

const call = <A>(
  target: Discovery,
  operation: string,
  token: string,
  request: (transport: Transport, options: CallOptions) => Promise<A>,
) =>
  Effect.tryPromise((signal) =>
    request(createConnectTransport({ baseUrl: target.url.origin }), {
      signal,
      timeoutMs: 10_000,
      headers: { Authorization: `Bearer ${token}` },
    }),
  ).pipe(
    Effect.catchTag("UnknownError", (error) =>
      Schema.is(Schema.instanceOf(ConnectError))(error.cause)
        ? Effect.fail(daemonError(operation, error.cause))
        : Effect.die(error.cause),
    ),
  );

const daemonError = (operation: string, cause: ConnectError) => {
  const ended = cause.metadata.get("Agx-Launch-Ended");
  return new DaemonError({
    operation,
    code: cause.code,
    ended: Schema.is(EndState)(ended) ? ended : null,
    cause,
  });
};

const watch = (
  target: Discovery,
  launchId: string,
  environmentInputs: Record<string, string>,
  token: LifecycleToken,
) =>
  Stream.unwrap(
    Effect.fn("AgxClient.watch")(function* () {
      const controller = new AbortController();
      yield* Effect.addFinalizer(() => Effect.sync(() => controller.abort()));
      const responses = createClient(
        ResourceService,
        createConnectTransport({ baseUrl: target.url.origin }),
      ).watchResources(
        { launchId, environmentInputs },
        { signal: controller.signal, headers: { Authorization: `Bearer ${token}` } },
      );
      return Stream.fromAsyncIterable(responses, (cause) => new Cause.UnknownError(cause)).pipe(
        Stream.catchTag("UnknownError", (error) =>
          Schema.is(Schema.instanceOf(ConnectError))(error.cause)
            ? Stream.fail(daemonError("watch resources", error.cause))
            : Stream.die(error.cause),
        ),
      );
    })(),
  );

export const makeAgxClient = Effect.fn("makeAgxClient")(() =>
  Effect.sync(() => {
    const resolve = Effect.fn("AgxClient.resolve")((target: Discovery, input: ResolveInput) =>
      call(target, "resolve resources", target.token, (transport, options) =>
        createClient(ResourceService, transport).resolveResources(input, options),
      ),
    );

    const prepare = Effect.fn("AgxClient.prepare")((target: Discovery, input: PrepareInput) =>
      call(target, "prepare resources", target.token, (transport, options) =>
        createClient(ResourceService, transport).prepareResources(input, options),
      ),
    );

    const renew = Effect.fn("AgxClient.renew")(
      (target: Discovery, launchId: string, token: LifecycleToken) =>
        call(target, "renew resources", token, (transport, options) =>
          createClient(LaunchService, transport).renewLaunch({ launchId }, options),
        ),
      Effect.asVoid,
    );

    const attach = Effect.fn("AgxClient.attach")(
      (target: Discovery, input: AttachInput) =>
        call(target, "attach resources", target.token, (transport, options) =>
          createClient(LaunchService, transport).attachLaunch(input, options),
        ),
      Effect.asVoid,
    );

    const release = Effect.fn("AgxClient.release")(
      (target: Discovery, launchId: string, token: LifecycleToken) =>
        call(target, "release resources", token, (transport, options) =>
          createClient(LaunchService, transport).finishLaunch(
            {
              launchId,
              outcome: { case: "resourcesReleased", value: true },
            },
            options,
          ),
        ),
      Effect.asVoid,
      Effect.catchTag("DaemonError", (error) =>
        error.code === Code.NotFound || error.ended !== null ? Effect.void : Effect.fail(error),
      ),
    );

    return AgxClient.of({ resolve, prepare, watch, renew, attach, release });
  }),
);

export const AgxClientLive = Layer.effect(AgxClient, makeAgxClient());
