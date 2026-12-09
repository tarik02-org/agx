import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { HubApi } from "../src/index.ts";

describe("Health", () => {
  it.effect("rejects a status other than ok", () =>
    Effect.gen(function* () {
      const result = yield* Schema.decodeUnknownEffect(HubApi.Health)({ status: "down", version: "1" }).pipe(
        Effect.result,
      );
      expect(result._tag).toBe("Failure");
    }),
  );
});
