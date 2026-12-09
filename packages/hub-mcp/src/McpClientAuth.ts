import * as Data from "effect/Data";
import * as HttpClientRequest from "effect/http/HttpClientRequest";

/** How agx hub authenticates as an OAuth client at the authorization server's token and revocation endpoints. */
export type ClientAuth = Data.TaggedEnum<{
  /** A public client: it sends its ID in the form. */
  None: { readonly clientId: string };
  /** `client_secret_basic`: its ID and secret as basic credentials. */
  SecretBasic: { readonly clientId: string; readonly secret: string };
  /** `client_secret_post`: its ID and secret in the form. */
  SecretPost: { readonly clientId: string; readonly secret: string };
}>;
export const ClientAuth = Data.taggedEnum<ClientAuth>();

/** A form sent to an endpoint, before the client's own fields. */
export type Form = ReadonlyArray<readonly [string, string]>;

// RFC 6749 section 2.3.1: the client ID and secret are form-encoded before they go into the basic credentials.
const formEncode = (value: string) => encodeURIComponent(value).replaceAll("%20", "+");

/** The request transform that sends `form` authenticated as the client. */
export const authorize = ClientAuth.$match({
  None:
    ({ clientId }) =>
    (form: Form) =>
      HttpClientRequest.bodyUrlParams([...form, ["client_id", clientId]]),
  SecretBasic:
    ({ clientId, secret }) =>
    (form: Form) =>
    (request: HttpClientRequest.HttpClientRequest) =>
      request.pipe(
        HttpClientRequest.bodyUrlParams(form),
        HttpClientRequest.basicAuth(formEncode(clientId), formEncode(secret)),
      ),
  SecretPost:
    ({ clientId, secret }) =>
    (form: Form) =>
      HttpClientRequest.bodyUrlParams([...form, ["client_id", clientId], ["client_secret", secret]]),
});
