import type { MessageInitShape } from "@bufbuild/protobuf";
import * as Context from "effect/Context";
import type * as Effect from "effect/Effect";
import type * as Stream from "effect/Stream";

import type {
  PublishSessionsRequestSchema,
  ConnectSessionSourceRequestSchema,
  ConnectSessionSourceResponse,
  SessionSourceSchema,
  ProviderSessionSchema,
} from "../gen/agx/v1/agx_pb.ts";
import type { DaemonError } from "./error.ts";
import type { Discovery } from "./schema.ts";

export type PublishInput = MessageInitShape<typeof PublishSessionsRequestSchema>;
export type ConnectInput = MessageInitShape<typeof ConnectSessionSourceRequestSchema>;
export type SessionSourceInput = MessageInitShape<typeof SessionSourceSchema>;
export type ProviderSessionInput = MessageInitShape<typeof ProviderSessionSchema>;

export class SessionProviderClient extends Context.Service<
  SessionProviderClient,
  {
    readonly publish: (target: Discovery, input: PublishInput) => Effect.Effect<void, DaemonError>;
    readonly connect: (
      target: Discovery,
      input: ConnectInput,
    ) => Stream.Stream<ConnectSessionSourceResponse, DaemonError>;
  }
>()("agx-client/SessionProviderClient") {}
