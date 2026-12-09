import * as Context from "effect/Context";
import type * as Effect from "effect/Effect";

import type { ConnectionError } from "./error.ts";
import type { Discovery } from "./schema.ts";

export class AgxConnection extends Context.Service<
  AgxConnection,
  {
    readonly discover: () => Effect.Effect<Discovery, ConnectionError>;
    readonly poll: () => Effect.Effect<Discovery, ConnectionError>;
    readonly reconnect: (instance: string) => Effect.Effect<Discovery, ConnectionError>;
  }
>()("agx-client/AgxConnection") {}
