import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as HttpClient from "effect/http/HttpClient";
import { McpHttp } from "./McpHttp.ts";

export const makeMcpHttp = Effect.fn("makeMcpHttp")(function* () {
  return McpHttp.of(yield* HttpClient.HttpClient);
});

/** `McpHttp` as the platform's `HttpClient`, as it is. */
export const McpHttpLive = Layer.effect(McpHttp, makeMcpHttp());
