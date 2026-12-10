import * as Config from "effect/Config";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as ServerInstructions from "./ServerInstructions.ts";
import { ServerConfig } from "./ServerConfig.ts";

// Below this, the pointer to the deferred instructions and the management text could crowd out everything else.
const InstructionsBudget = Schema.Int.check(Schema.isGreaterThanOrEqualTo(1000));

/**
 * Short enough to stay well under proxy and MCP client timeouts, while letting fast tool calls and quick inline
 * approvals finish without detaching.
 */
export const defaultBackgroundAfter = Duration.seconds(45);

export const makeServerConfig = Effect.fn("makeServerConfig")(function* () {
  const host = yield* Config.String("AGX_HUB_HOST").pipe(Config.withDefault("127.0.0.1"));
  const port = yield* Config.Port("AGX_HUB_PORT").pipe(Config.withDefault(4380));
  const version = yield* Config.String("AGX_HUB_VERSION").pipe(Config.withDefault("dev"));
  const instructionsBudget = yield* Config.schema(InstructionsBudget, "AGX_HUB_INSTRUCTIONS_BUDGET").pipe(
    Config.withDefault(ServerInstructions.defaultBudget),
  );
  const backgroundAfter = yield* Config.Duration("AGX_HUB_BACKGROUND_AFTER").pipe(
    Config.withDefault(defaultBackgroundAfter),
  );
  return ServerConfig.of({ host, port, version, instructionsBudget, backgroundAfter });
});

export const ServerConfigLive = Layer.effect(ServerConfig, makeServerConfig());
