import * as Resource from "@agx-hub/domain/Resource";
import * as Session from "@agx-hub/domain/Session";
import { describe, expect, it } from "@effect/vitest";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as HttpClientError from "effect/http/HttpClientError";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import { decodeFailure, failureMessage, failureTag } from "../src/components/errors.tsx";
import { filled, formSchema } from "../src/components/form.tsx";

const isSlug = Schema.is(Resource.Slug);

const Example = formSchema({ kind: Schema.Literals(["a", "b"]), name: Schema.String, id: Schema.String }, (value) => [
  [["name"], filled(value.name), "Give it a name"],
  [["id"], value.kind !== "b" || isSlug(value.id), "Use a slug"],
]);

/** The issues of validating `value` as the form does; the schema validates synchronously. */
const issuesOf = (
  value: typeof Example.Type | { readonly kind: string; readonly name: string; readonly id: string },
) => {
  const result = Example["~standard"].validate(value);
  return "then" in result ? [] : (result.issues ?? []).map((issue) => ({ path: issue.path, message: issue.message }));
};

describe("formSchema", () => {
  it("reports every broken rule at once, at its field", () => {
    expect(issuesOf({ kind: "b", name: "  ", id: "Not A Slug" })).toEqual([
      { path: ["name"], message: "Give it a name" },
      { path: ["id"], message: "Use a slug" },
    ]);
  });

  it("checks a rule only when the values it depends on call for it", () => {
    expect(issuesOf({ kind: "a", name: "Name", id: "Not A Slug" })).toEqual([]);
  });

  it("still rejects values of the wrong shape", () => {
    expect(issuesOf({ kind: "c", name: "x", id: "" }).length).toBeGreaterThan(0);
  });
});

describe("failures", () => {
  it("words the API's typed errors and keeps their tag", () => {
    const failure = decodeFailure(new Resource.ResourceIdTaken({ resourceId: "github" }));
    expect(failureMessage(failure)).toBe("A resource with ID github already exists");
    expect(failureTag(failure)).toBe("ResourceIdTaken");
  });

  it("uses the message of errors that carry one", () => {
    expect(failureMessage(decodeFailure(new Session.Forbidden({ message: "Only owners and admins" })))).toBe(
      "Only owners and admins",
    );
  });

  it("says the server is unreachable for transport failures", () => {
    const request = HttpClientRequest.get("http://agx-hub.test/api/me");
    const failure = decodeFailure(
      new HttpClientError.HttpClientError({ reason: new HttpClientError.TransportError({ request }) }),
    );
    expect(failureMessage(failure)).toMatch(/could not be reached/);
  });

  it("falls back for anything else", () => {
    expect(failureMessage(decodeFailure(42))).toBe("Something went wrong.");
    expect(failureTag(Option.none())).toBeUndefined();
  });
});
