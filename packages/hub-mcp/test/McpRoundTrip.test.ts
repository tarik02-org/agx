import { ProtocolErrorCode } from "@modelcontextprotocol/client";
import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as Headers from "effect/http/Headers";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpServer from "effect/http/HttpServer";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import type { McpClient } from "../src/index.ts";
import { McpError, McpSchema, McpServer } from "../src/index.ts";
import { makeMcpClient } from "../src/McpClientLive.ts";
import { McpHttp } from "../src/McpHttp.ts";
import { McpHttpLive } from "../src/McpHttpLive.ts";
import { McpServerLive } from "../src/McpServerLive.ts";
import * as TestRoute from "./TestRoute.ts";

const echo = McpServer.tool({
  name: "echo",
  description: "Returns its text",
  parameters: Schema.Struct({ text: Schema.String }),
  handler: ({ text }) => Effect.succeed({ content: [McpSchema.text(text)] }),
});

const explode = McpServer.tool({
  name: "explode",
  parameters: Schema.Struct({}),
  handler: () => Effect.fail(McpError.toolError("explode", "it blew up")),
});

// Asks for confirmation through an elicitation when the client can answer one, and refuses otherwise.
const confirm = McpServer.tool({
  name: "confirm",
  parameters: Schema.Struct({}),
  handler: (_, call) =>
    Effect.gen(function* () {
      if (!call.canElicit) {
        return yield* McpError.toolError("confirm", "cannot elicit");
      }
      const answer = call.elicited("ok");
      if (Option.isNone(answer)) {
        return new McpServer.InputRequired({
          elicitations: {
            ok: {
              message: "Go ahead?",
              requestedSchema: { type: "object", properties: { ok: { type: "boolean" } }, required: ["ok"] },
            },
          },
        });
      }
      return { content: [McpSchema.text(`${answer.value.action}:${String(answer.value.content?.["ok"])}`)] };
    }),
});

// Reads the request the tool call arrived on, as hub tools read the caller's identity.
const whoami = McpServer.tool({
  name: "whoami",
  parameters: Schema.Struct({}),
  handler: () =>
    Effect.gen(function* () {
      const request = yield* HttpServerRequest.HttpServerRequest;
      const user = Headers.get(request.headers, "x-user").pipe(Option.getOrElse(() => "anonymous"));
      return { content: [McpSchema.text(user)] };
    }),
});

// The definition is computed per request: `x-admin` callers also get `explode`.
const definition = Effect.gen(function* () {
  const request = yield* HttpServerRequest.HttpServerRequest;
  const admin = Option.isSome(Headers.get(request.headers, "x-admin"));
  return { tools: admin ? [echo, whoami, explode] : [echo, whoami, confirm], clientKey: "round-trip" };
});

const layerServer = HttpRouter.serve(TestRoute.route("/mcp", definition)).pipe(
  Layer.provideMerge(McpServerLive({ name: "test-server", version: "1.0.0" })),
  Layer.provideMerge(NodeHttpServer.layerTest),
);

const layerHttp = McpHttpLive.pipe(Layer.provide(FetchHttpClient.layer));

const connect = ({ headers, ...options }: Omit<McpClient.Options, "url"> & { readonly headers?: Headers.Input }) =>
  HttpServer.addressFormattedWith((address) =>
    makeMcpClient({ url: `${address.replace("0.0.0.0", "127.0.0.1")}/mcp`, ...options }),
  ).pipe(
    Effect.updateService(McpHttp, HttpClient.mapRequest(HttpClientRequest.setHeaders(headers ?? {}))),
    Effect.provide(layerHttp),
  );

describe("McpClient against McpServer", () => {
  it.layer(layerServer)((it) => {
    for (const versionNegotiation of ["auto", "legacy"] as const) {
      describe(`${versionNegotiation} negotiation`, () => {
        it.effect("lists the tools the request's definition selects", () =>
          Effect.gen(function* () {
            const plain = yield* connect({ versionNegotiation });
            const admin = yield* connect({ versionNegotiation, headers: { "x-admin": "1" } });
            expect((yield* plain.listTools).map((tool) => tool.name)).toEqual(["echo", "whoami", "confirm"]);
            const tools = yield* admin.listTools;
            expect(tools.map((tool) => tool.name)).toEqual(["echo", "whoami", "explode"]);
            expect(tools[0]?.inputSchema).toMatchObject({
              type: "object",
              properties: { text: { type: "string" } },
              required: ["text"],
            });
          }).pipe(Effect.scoped),
        );

        it.effect("negotiates the protocol revision", () =>
          Effect.gen(function* () {
            const client = yield* connect({ versionNegotiation });
            if (versionNegotiation === "auto") {
              expect(client.protocolVersion).toBe("2026-07-28");
            } else {
              expect(client.protocolVersion).toMatch(/^2025-/);
            }
          }).pipe(Effect.scoped),
        );

        it.effect("calls a tool", () =>
          Effect.gen(function* () {
            const client = yield* connect({ versionNegotiation });
            const result = yield* client.callTool("echo", { text: "hello" });
            expect(result.content).toEqual([{ type: "text", text: "hello" }]);
          }).pipe(Effect.scoped),
        );

        it.effect("runs tool handlers with the request's context", () =>
          Effect.gen(function* () {
            const client = yield* connect({ versionNegotiation, headers: { "x-user": "alice" } });
            const result = yield* client.callTool("whoami");
            expect(result.content).toEqual([{ type: "text", text: "alice" }]);
          }).pipe(Effect.scoped),
        );

        it.effect("surfaces a tool failure as McpToolError", () =>
          Effect.gen(function* () {
            const client = yield* connect({ versionNegotiation, headers: { "x-admin": "1" } });
            const error = yield* client.callTool("explode").pipe(Effect.flip);
            expect(error).toBeInstanceOf(McpError.McpToolError);
            expect(error).toMatchObject({ tool: "explode", message: "it blew up" });
          }).pipe(Effect.scoped),
        );

        it.effect("answers arguments that do not decode with McpToolError", () =>
          Effect.gen(function* () {
            const client = yield* connect({ versionNegotiation });
            const error = yield* client.callTool("echo", { text: 42 }).pipe(Effect.flip);
            expect(error._tag).toBe("McpToolError");
            expect(error.message).toContain("Invalid arguments");
          }).pipe(Effect.scoped),
        );

        it.effect("surfaces an unknown tool as McpProtocolError", () =>
          Effect.gen(function* () {
            const client = yield* connect({ versionNegotiation });
            const error = yield* client.callTool("explode").pipe(Effect.flip);
            expect(error).toBeInstanceOf(McpError.McpProtocolError);
            expect(error).toMatchObject({ method: "tools/call", code: ProtocolErrorCode.InvalidParams });
          }).pipe(Effect.scoped),
        );
      });
    }

    it.effect("answers an elicitation inline on the 2026-07-28 revision", () =>
      Effect.gen(function* () {
        const asked: Array<string> = [];
        const client = yield* connect({
          elicitation: (request) =>
            Effect.sync(() => {
              asked.push(request.message);
              return { action: "accept", content: { ok: true } };
            }),
        });
        const result = yield* client.callTool("confirm");
        expect(asked).toEqual(["Go ahead?"]);
        expect(result.content).toEqual([{ type: "text", text: "accept:true" }]);
      }).pipe(Effect.scoped),
    );

    it.effect("tells a handler the client cannot elicit without the capability or on the 2025 handshake", () =>
      Effect.gen(function* () {
        const plain = yield* connect({});
        expect((yield* plain.callTool("confirm").pipe(Effect.flip)).message).toBe("cannot elicit");
        const legacy = yield* connect({
          versionNegotiation: "legacy",
          elicitation: () => Effect.succeed({ action: "accept" }),
        });
        expect((yield* legacy.callTool("confirm").pipe(Effect.flip)).message).toBe("cannot elicit");
      }).pipe(Effect.scoped),
    );

    it.effect("fails to connect with McpConnectError", () =>
      Effect.gen(function* () {
        const error = yield* HttpServer.addressFormattedWith((address) =>
          makeMcpClient({ url: `${address.replace("0.0.0.0", "127.0.0.1")}/missing` }),
        ).pipe(Effect.provide(layerHttp), Effect.scoped, Effect.flip);
        expect(error._tag).toBe("McpConnectError");
      }),
    );

    it.effect("forgets a call it refused before running it", () =>
      Effect.gen(function* () {
        const server = yield* McpServer.McpServer;
        const url = yield* HttpServer.addressFormattedWith((address) =>
          Effect.succeed(`${address.replace("0.0.0.0", "127.0.0.1")}/mcp`),
        );
        const client = yield* HttpClient.HttpClient;
        const response = yield* client.execute(
          HttpClientRequest.post(url).pipe(
            HttpClientRequest.setHeader("accept", "application/json, text/event-stream"),
            HttpClientRequest.setHeader("mcp-protocol-version", "2025-06-18"),
            HttpClientRequest.bodyJsonUnsafe({
              jsonrpc: "2.0",
              id: 77,
              method: "tools/call",
              params: { name: "no-such-tool", arguments: {} },
            }),
          ),
        );
        expect(yield* response.text).toContain("no-such-tool");
        // Without an authorization header or session, the call's key is its ID alone.
        expect(yield* server.cancel("\u0000\u0000n:77")).toBe(false);
      }).pipe(Effect.provide(FetchHttpClient.layer)),
    );
  });
});
