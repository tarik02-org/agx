import * as Data from "effect/Data";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import type * as Redacted from "effect/Redacted";

/** How a request to GitHub's API or its container registry authenticates. */
export type Credential = Data.TaggedEnum<{
  /** `Authorization: Bearer`: a GitHub token on the API, a pull token on the registry. */
  Bearer: { readonly token: Redacted.Redacted };
  /** `Authorization: Basic`: how the registry's token service takes a GitHub token, as the password. */
  Basic: { readonly username: string; readonly password: Redacted.Redacted };
}>;
export const Credential = Data.taggedEnum<Credential>();

/** The request transform that authenticates as `credential`. */
export const authorize = Credential.$match({
  Bearer: ({ token }) => HttpClientRequest.bearerToken(token),
  Basic: ({ username, password }) => HttpClientRequest.basicAuth(username, password),
});
