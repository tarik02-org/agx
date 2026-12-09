/**
 * Looks at an MCP server's URL before it is added (`ServerProbe`): one anonymous `initialize` over Streamable HTTP
 * tells whether it answers, speaks MCP, wants authentication, and what it calls itself; a refusal leads to OAuth
 * discovery (`McpOAuth.discover`), which tells how a user would sign in. Both go through `NetworkGuard`: a member
 * names the URL, so it may not point into agx hub's own network.
 *
 * It sends the request itself instead of going through `McpClient`: the SDK client hides the HTTP status and the
 * `WWW-Authenticate` challenge, which are exactly what the probe is after.
 */
import type * as ServerProbe from "@agx-hub/domain/ServerProbe";
import * as Context from "effect/Context";
import type * as Effect from "effect/Effect";

export class UpstreamProbe extends Context.Service<
  UpstreamProbe,
  {
    readonly probe: (url: string) => Effect.Effect<ServerProbe.ProbeResult>;
  }
>()("@agx-hub/server/UpstreamProbe") {}
