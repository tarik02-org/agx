import type { MessageInitShape } from "@bufbuild/protobuf";
import * as Context from "effect/Context";
import type * as Effect from "effect/Effect";
import type * as Stream from "effect/Stream";

import type {
  AttachLaunchRequestSchema,
  PrepareResourcesRequestSchema,
  ResolveResourcesRequestSchema,
  PrepareResourcesResponse,
  ResolveResourcesResponse,
  WatchResourcesResponse,
} from "../gen/agx/v1/agx_pb.ts";
import type { DaemonError } from "./error.ts";
import type { Discovery, LifecycleToken } from "./schema.ts";

export type ResolveInput = MessageInitShape<typeof ResolveResourcesRequestSchema>;
export type PrepareInput = MessageInitShape<typeof PrepareResourcesRequestSchema>;
export type AttachInput = MessageInitShape<typeof AttachLaunchRequestSchema>;

export class AgxClient extends Context.Service<
  AgxClient,
  {
    readonly resolve: (
      target: Discovery,
      input: ResolveInput,
    ) => Effect.Effect<ResolveResourcesResponse, DaemonError>;
    readonly prepare: (
      target: Discovery,
      input: PrepareInput,
    ) => Effect.Effect<PrepareResourcesResponse, DaemonError>;
    readonly watch: (
      target: Discovery,
      launchId: string,
      environmentInputs: Record<string, string>,
      token: LifecycleToken,
    ) => Stream.Stream<WatchResourcesResponse, DaemonError>;
    readonly renew: (
      target: Discovery,
      launchId: string,
      token: LifecycleToken,
    ) => Effect.Effect<void, DaemonError>;
    readonly attach: (target: Discovery, input: AttachInput) => Effect.Effect<void, DaemonError>;
    readonly release: (
      target: Discovery,
      launchId: string,
      token: LifecycleToken,
    ) => Effect.Effect<void, DaemonError>;
  }
>()("agx-client/AgxClient") {}
