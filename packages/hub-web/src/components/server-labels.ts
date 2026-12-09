import * as Resource from "@agx-hub/domain/Resource";

/** How people get into a server, in a few words. */
export const authSummary = (auth: Resource.McpAuth): string =>
  [
    ...(Resource.personalMethods(auth).some((method) => method.kind === "oauth") ? ["sign-in"] : []),
    ...(auth.some(Resource.McpAuthMethod.guards.Bearer) ? ["token"] : []),
    ...(auth.some(Resource.McpAuthMethod.guards.Headers) ? ["headers"] : []),
    ...(Resource.sharedCredentialIds(auth).length > 0 ? ["shared credential"] : []),
    ...(Resource.allowsAnonymous(auth) ? ["no sign-in"] : []),
  ].join(", ");

/** A server URL's host, for a list. */
export const hostOf = (url: string): string => (URL.canParse(url) ? new URL(url).host : url);
