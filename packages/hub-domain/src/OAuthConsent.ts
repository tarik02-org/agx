import * as Schema from "effect/Schema";
import * as Machine from "./Machine.ts";

/** The harness asking for access, as it registered itself (dynamic client registration). */
export const OAuthClientInfo = Schema.Struct({
  clientId: Schema.String,
  name: Schema.NullOr(Schema.String),
  uri: Schema.NullOr(Schema.String),
  icon: Schema.NullOr(Schema.String),
});
export interface OAuthClientInfo extends Schema.Schema.Type<typeof OAuthClientInfo> {}

/**
 * The user's answer on the consent page. `oauthQuery` is the signed query string the authorization server sent the
 * browser to the page with; the grant is bound to `machine` when `accept` is true (`machine` is ignored otherwise).
 */
export const ConsentDecision = Schema.Struct({
  oauthQuery: Schema.String,
  accept: Schema.Boolean,
  machine: Schema.optional(Machine.MachineChoice),
  /** The scopes granted, of those the harness asked for; absent grants them all. */
  scopes: Schema.optional(Schema.Array(Schema.String)),
});
export interface ConsentDecision extends Schema.Schema.Type<typeof ConsentDecision> {}

/** Where to send the browser next: the harness's redirect URI, with a code or an error. */
export const ConsentRedirect = Schema.Struct({ redirectUrl: Schema.String });
export interface ConsentRedirect extends Schema.Schema.Type<typeof ConsentRedirect> {}
