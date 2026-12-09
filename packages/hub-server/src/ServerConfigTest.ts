import * as Duration from "effect/Duration";
import * as Layer from "effect/Layer";
import * as ServerInstructions from "./ServerInstructions.ts";
import { ServerConfig } from "./ServerConfig.ts";

export const ServerConfigTest = (overrides: Partial<ServerConfig["Service"]> = {}) =>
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
