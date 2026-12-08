/**
 * What agx hub finds out about an MCP server's URL before it is added: whether it answers, speaks MCP, wants
 * authentication and how (RFC 9728 protected resource metadata, RFC 8414 authorization server metadata), and, when it
 * lets agx hub in anonymously, what it calls itself.
 */
import * as Schema from "effect/Schema";
import * as Resource from "./Resource.ts";

export const ProbeRequest = Schema.Struct({ url: Resource.HttpUrl });
export interface ProbeRequest extends Schema.Schema.Type<typeof ProbeRequest> {}

/** What the server said about itself in its `initialize` answer. */
export const ProbedServer = Schema.Struct({
  name: Schema.String,
  title: Schema.NullOr(Schema.String),
  version: Schema.NullOr(Schema.String),
  instructions: Schema.NullOr(Schema.String),
});
export interface ProbedServer extends Schema.Schema.Type<typeof ProbedServer> {}

/** The OAuth authorization server the MCP server points to. */
export const ProbedOAuth = Schema.Struct({
  issuer: Schema.String,
  /** It registers clients dynamically (RFC 7591), so no client ID needs to be entered. */
  dynamicRegistration: Schema.Boolean,
  scopes: Schema.Array(Schema.String),
  /** The server published protected resource metadata (it names its authorization server itself). */
  resourceMetadata: Schema.Boolean,
});
export interface ProbedOAuth extends Schema.Schema.Type<typeof ProbedOAuth> {}

export const ProbeResult = Schema.Struct({
  url: Schema.String,
  /** Something answered HTTP at the URL. */
  reachable: Schema.Boolean,
  /**
   * Nothing answered within the probe's time; the server may still work (some take long to start a session), so it
   * may be added anyway.
   */
  timedOut: Schema.Boolean,
  /** It answered `initialize` as an MCP server, or refused it with a bearer challenge as one does. */
  mcp: Schema.Boolean,
  /** It refused anonymous access (401). */
  requiresAuth: Schema.Boolean,
  server: Schema.NullOr(ProbedServer),
  oauth: Schema.NullOr(ProbedOAuth),
  /** What went wrong, in a sentence, when it is not a usable MCP server. */
  error: Schema.NullOr(Schema.String),
  /** A name for the server: its title or name when it said, else from the URL's host. */
  suggestedName: Schema.String,
});
export interface ProbeResult extends Schema.Schema.Type<typeof ProbeResult> {}

/**
 * The auth methods a probe suggests for a new server: none when it let agx hub in, a personal OAuth sign-in when it
 * pointed to an authorization server (named after its host, asking for the scopes it offers), else a personal token.
 */
export const suggestedAuth = (probe: ProbeResult | null): Resource.McpAuth => {
  if (probe === null || !probe.requiresAuth) {
    return [Resource.McpAuthMethod.cases.None.make({})];
  }
  if (probe.oauth === null) {
    return [Resource.McpAuthMethod.cases.Bearer.make({})];
  }
  const host = /^https?:\/\/(?:[^@/]*@)?([^/:?#]+)/i.exec(probe.oauth.issuer)?.[1] ?? null;
  return [
    Resource.McpAuthMethod.cases.OAuth.make({
      key: "oauth",
      label: host === null ? "OAuth sign-in" : `Sign in with ${host}`,
      settings: { clientId: null, scopes: probe.oauth.scopes.join(" "), redirect: "hub", loopbackPort: 3000 },
    }),
  ];
};
