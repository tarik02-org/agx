import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Command from "effect/cli/Command";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as Cli from "./Cli.ts";
import * as Diagnostics from "./Diagnostics.ts";

Cli.command.pipe(
  Command.run({ version: "0.0.0" }),
  // What the failure's message leaves out (a command's standard error, a response's body), before it is reported.
  Effect.tapCause((cause) => Effect.forEach(Diagnostics.ofCause(cause), (detail) => Console.error(detail))),
  Effect.provide(Layer.mergeAll(NodeServices.layer, FetchHttpClient.layer)),
  NodeRuntime.runMain,
);
