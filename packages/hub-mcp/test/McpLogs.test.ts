import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";
import { McpLogs } from "../src/index.ts";
import type { McpSchema } from "../src/index.ts";

const log = (data: string) =>
  `id: s-1\nevent: message\ndata: {"jsonrpc":"2.0","method":"notifications/message","params":{"level":"info","data":"${data}"}}\n\n`;
const result = 'event: message\ndata: {"jsonrpc":"2.0","id":3,"result":{"content":[]}}\n\n';
const priming = "id: s-0\ndata: \n\n";
const retry = "retry: 1000\n\n";

const listener = () => Effect.void;
const other = () => Effect.void;

describe("McpLogs", () => {
  it("splits SSE text into raw events, keeping what follows the last one", () => {
    expect(McpLogs.splitEvents(`${priming}${result}data: par`)).toEqual({
      events: [priming, result],
      rest: "data: par",
    });
    expect(McpLogs.splitEvents("data: a\r\n\r\ndata: b\r\rx")).toEqual({
      events: ["data: a\r\n\r\n", "data: b\r\r"],
      rest: "x",
    });
  });

  it("finds the log message of an event, and none in others", () => {
    expect(McpLogs.logMessageOf(log("hi"))).toEqual(Option.some({ level: "info", data: "hi" }));
    expect(McpLogs.logMessageOf(result)).toEqual(Option.none());
    expect(McpLogs.logMessageOf(priming)).toEqual(Option.none());
    expect(McpLogs.logMessageOf("data: not json\n\n")).toEqual(Option.none());
  });

  it.effect("hands a stream's log messages to its call and passes everything else byte for byte", () =>
    Effect.gen(function* () {
      const text = `${priming}${log("one")}${retry}${log("two")}${result}`;
      const bytes = new TextEncoder().encode(text);
      // Chunked mid-event and mid-character boundaries alike.
      const chunks = [bytes.slice(0, 7), bytes.slice(7, 60), bytes.slice(60, 200), bytes.slice(200)];
      const logs: Array<McpSchema.LogMessage> = [];
      const out = yield* Stream.fromIterable(chunks).pipe(
        McpLogs.routeLogs((message) => Effect.sync(() => logs.push(message))),
        Stream.decodeText,
        Stream.mkString,
      );
      expect(out).toBe(`${priming}${retry}${result}`);
      expect(logs.map((message) => message.data)).toEqual(["one", "two"]);
    }),
  );

  it("delivers a message that names no call only when every call in flight has one owner", () => {
    expect(McpLogs.unrelatedListeners([])).toEqual([]);
    // A call without an owner may be one of several users' on a shared connection: it gets none, even alone.
    expect(McpLogs.unrelatedListeners([{ owner: undefined, onLog: listener }])).toEqual([]);
    expect(McpLogs.unrelatedListeners([{ owner: "ann", onLog: listener }])).toEqual([listener]);
    expect(
      McpLogs.unrelatedListeners([
        { owner: "ann", onLog: listener },
        { owner: "ann", onLog: other },
        { owner: "ann", onLog: undefined },
      ]),
    ).toEqual([listener, other]);
    expect(
      McpLogs.unrelatedListeners([
        { owner: "ann", onLog: listener },
        { owner: "bob", onLog: other },
      ]),
    ).toEqual([]);
    // A call without an owner shares with no other, even one without a listener.
    expect(
      McpLogs.unrelatedListeners([
        { owner: undefined, onLog: listener },
        { owner: undefined, onLog: undefined },
      ]),
    ).toEqual([]);
  });
});
