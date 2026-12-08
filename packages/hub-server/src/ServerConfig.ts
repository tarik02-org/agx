import * as Config from "effect/Config";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as ServerInstructions from "./ServerInstructions.ts";

export class ServerConfig extends Context.Service<
  ServerConfig,
  {
    readonly host: string;
    readonly port: number;
    readonly version: string;
    /** How long the MCP server instructions may be, in UTF-16 code units (see `ServerInstructions`). */
    readonly instructionsBudget: number;
    /**
     * How long a call that needs the user's approval in the web app waits for their decision before it answers the
     * link to come back with instead (`Approvals.ask`); zero answers the link at once.
     */
    readonly approvalWait: Duration.Duration;
  }
>()("@agx-hub/server/ServerConfig") {}

// Below this, the pointer to the deferred instructions and the management text could crowd out everything else.
const InstructionsBudget = Schema.Int.check(Schema.isGreaterThanOrEqualTo(1000));

/**
 * Long enough to see the link and decide, and short of the tool-call timeouts clients commonly use, so the call
 * answers before its client gives up on it.
 */
export const defaultApprovalWait = Duration.minutes(5);

export const make = Effect.fn("ServerConfig.make")(function* () {
  const host = yield* Config.String("AGX_HUB_HOST").pipe(Config.withDefault("127.0.0.1"));
  const port = yield* Config.Port("AGX_HUB_PORT").pipe(Config.withDefault(4380));
  const version = yield* Config.String("AGX_HUB_VERSION").pipe(Config.withDefault("dev"));
  const instructionsBudget = yield* Config.schema(InstructionsBudget, "AGX_HUB_INSTRUCTIONS_BUDGET").pipe(
    Config.withDefault(ServerInstructions.defaultBudget),
  );
  const approvalWait = yield* Config.Duration("AGX_HUB_APPROVAL_WAIT").pipe(Config.withDefault(defaultApprovalWait));
  return ServerConfig.of({ host, port, version, instructionsBudget, approvalWait });
});

export const layer = Layer.effect(ServerConfig, make());

export const layerTest = (overrides: Partial<ServerConfig["Service"]> = {}) =>
  Layer.succeed(
    ServerConfig,
    ServerConfig.of({
      host: "127.0.0.1",
      port: 0,
      version: "test",
      instructionsBudget: ServerInstructions.defaultBudget,
      // Calls that need approval answer the link at once, unless a test waits for the decision on purpose.
      approvalWait: Duration.zero,
      ...overrides,
    }),
  );
