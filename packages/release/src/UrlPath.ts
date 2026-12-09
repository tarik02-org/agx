import * as Data from "effect/Data";
import * as Predicate from "effect/Predicate";

/**
 * URL paths built from a template whose interpolated values are encoded: `make` encodes each value as one path
 * segment, `segments` keeps a value's `/` as separators and encodes the rest, `raw` inserts a value as it is. Effect has
 * no such helper. The hub has its own copy (`@agx-hub/domain/UrlPath`): this tool imports no workspace package.
 */

export type Part = Data.TaggedEnum<{
  Raw: { readonly value: string };
  Segments: { readonly value: string };
}>;
const Part = Data.taggedEnum<Part>();

/** A value inserted as written: a base URL, or a path already encoded. */
export const raw = (value: string): Part => Part.Raw({ value });

/** A value of several path segments (`release/next`): its `/` stay separators, each segment is encoded. */
export const segments = (value: string): Part => Part.Segments({ value });

const encodePart = Part.$match({
  Raw: ({ value }) => value,
  Segments: ({ value }) => value.split("/").map(encodeURIComponent).join("/"),
});

const encode = (value: string | number | Part): string =>
  Predicate.isString(value) || Predicate.isNumber(value) ? encodeURIComponent(value) : encodePart(value);

/** `make\`/repos/${owner}/${name}/releases/${id}\``: each value one encoded segment, unless `raw` or `segments`. */
export const make = (template: TemplateStringsArray, ...values: ReadonlyArray<string | number | Part>): string =>
  values.reduce<string>(
    (path, value, index) => `${path}${encode(value)}${template[index + 1] ?? ""}`,
    template[0] ?? "",
  );
