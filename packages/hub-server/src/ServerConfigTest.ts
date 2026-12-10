import * as Duration from "effect/Duration";
import * as Layer from "effect/Layer";
import {
  defaultBackgroundMaxConcurrentPerSession,
  defaultBackgroundMaxConcurrentPerUser,
  defaultBackgroundMaxResultBytes,
  defaultBackgroundMaxWatchesPerCall,
  defaultBackgroundMaxWebhookBytes,
} from "./ServerConfigLive.ts";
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
      // Approval-held calls detach immediately unless a test overrides `backgroundAfter` to wait inline.
      backgroundAfter: Duration.zero,
      backgroundMaxConcurrentPerSession: defaultBackgroundMaxConcurrentPerSession,
      backgroundMaxConcurrentPerUser: defaultBackgroundMaxConcurrentPerUser,
      backgroundMaxResultBytes: defaultBackgroundMaxResultBytes,
      backgroundMaxWebhookBytes: defaultBackgroundMaxWebhookBytes,
      backgroundMaxWatchesPerCall: defaultBackgroundMaxWatchesPerCall,
      ...overrides,
    }),
  );
