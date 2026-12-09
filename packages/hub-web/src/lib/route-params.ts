import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

/**
 * A route's `params.parse`: its path parameters decoded with `schema` (a branded ID with its brand). Parameters that do
 * not decode make the route not match, so the path is not found.
 */
export const decodeParams = <A>(schema: Schema.Decoder<A>) => {
  const decode = Schema.decodeUnknownOption(schema);
  return (raw: Readonly<Record<string, string>>): A | false => Option.getOrElse(decode(raw), (): false => false);
};
