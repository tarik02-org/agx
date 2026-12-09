import * as Schema from "effect/Schema";
import * as Client from "./Client.ts";

/** The harness asking for access, as it registered itself (dynamic client registration). */
export const OAuthClientInfo = Schema.Struct({
  oauthClientId: Schema.String,
  name: Schema.NullOr(Schema.String),
  uri: Schema.NullOr(Schema.String),
  icon: Schema.NullOr(Schema.String),
});
export type OAuthClientInfo = typeof OAuthClientInfo.Type;

/**
 * The user's answer on the consent page. `oauthQuery` is the signed query string the authorization server sent the
 * browser to the page with; the grant becomes a credential of `client` when `accept` is true (`client` is ignored
 * otherwise).
 */
export const ConsentDecision = Schema.Struct({
  oauthQuery: Schema.String,
  accept: Schema.Boolean,
  client: Schema.optional(Client.ClientChoice),
});
export type ConsentDecision = typeof ConsentDecision.Type;

/** Where to send the browser next: the harness's redirect URI, with a code or an error. */
export const ConsentRedirect = Schema.Struct({ redirectUrl: Schema.String });
export type ConsentRedirect = typeof ConsentRedirect.Type;
