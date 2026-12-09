import { describe, expect, it } from "@effect/vitest";
import * as UrlPath from "../src/UrlPath.ts";

describe("UrlPath", () => {
  it("encodes each value as one segment, unless it is raw or several segments", () => {
    expect(UrlPath.make`/secrets/${"a b/c?"}`).toBe("/secrets/a%20b%2Fc%3F");
    expect(UrlPath.make`/releases/${7}/assets`).toBe("/releases/7/assets");
    expect(UrlPath.make`${UrlPath.raw("skill://")}${"my skill"}/${UrlPath.segments("refs/a b.md")}`).toBe(
      "skill://my%20skill/refs/a%20b.md",
    );
  });
});
