import * as Effect from "effect/Effect";
import * as HttpRouter from "effect/http/HttpRouter";
import { McpServer } from "../src/index.ts";

/** Mounts the MCP endpoint at `path`, answering each request from the definition `definition` computes for it. */
export const route = <E, R, RT>(
  path: HttpRouter.PathInput,
  definition: Effect.Effect<McpServer.Definition<RT>, E, R>,
) =>
  HttpRouter.use((router) =>
    Effect.gen(function* () {
      const server = yield* McpServer.McpServer;
      yield* router.add(
        "*",
        path,
        Effect.flatMap(definition, (resolved) => server.serve(resolved)),
      );
    }),
  );
