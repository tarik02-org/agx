/**
 * Keeps requests to member-named URLs (probing an MCP server, OAuth discovery and its authorization server, and
 * background call webhooks) off agx hub's own network: loopback, private, link-local and other non-public addresses
 * are refused, by the URL's host and by every address its name resolves to, on each redirect too.
 * `AGX_HUB_ALLOWED_NETWORKS` names exceptions: a network lets the addresses in it through, a host name lets that name
 * through whatever it resolves to. A list rather than an off switch, because the need is usually narrow: upstream
 * servers on the deployment's own network, or a host whose fake-IP DNS proxy answers public names with addresses in a
 * reserved range.
 *
 * `makePublicClient` pins DNS resolution at TCP connect time through Undici's `connect.lookup`, refusing failed lookups
 * and any non-public address before dialing so DNS rebinding between check and connect cannot bypass the guard.
 */
import * as Context from "effect/Context";
import type * as Effect from "effect/Effect";
import type * as Option from "effect/Option";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
import type * as HttpClient from "effect/http/HttpClient";
import * as Host from "effect/net/Host";
import * as IpNetwork from "effect/net/IpNetwork";
import * as NetAddress from "effect/net/NetAddress";

/** Shared, benchmarking and "this network" ranges the address predicates leave out. */
const reserved = ["0.0.0.0/8", "100.64.0.0/10", "192.0.0.0/24", "198.18.0.0/15"].map(IpNetwork.fromStringUnsafe);

/** Whether an address is not on the public internet; IPv4-mapped IPv6 addresses count as the IPv4 they embed. */
export const isInternalAddress = (input: NetAddress.IpAddress): boolean => {
  const address = NetAddress.toCanonical(input);
  return (
    !NetAddress.isUnicast(address) ||
    NetAddress.isLoopback(address) ||
    NetAddress.isLinkLocal(address) ||
    (NetAddress.isIpv4Address(address) &&
      (NetAddress.isPrivate(address) || reserved.some((network) => IpNetwork.contains(network, address)))) ||
    (NetAddress.isIpv6Address(address) && NetAddress.isUniqueLocal(address))
  );
};

/** A URL's host as parsed: an address, or a name to resolve. Zoned IPv6 literals are link-local, so internal. */
export const parseHost = (hostname: string) => Host.hostFromString(hostname.replace(/^\[(.*)\]$/, "$1"));

export class NetworkGuard extends Context.Service<
  NetworkGuard,
  {
    /** `client` refusing internal addresses outside the allowed ones, redirects included. */
    readonly guard: (client: HttpClient.HttpClient) => HttpClient.HttpClient;
    /** `client` refusing all non-public addresses regardless of `AGX_HUB_ALLOWED_NETWORKS`, redirects included. */
    readonly guardPublic: (client: HttpClient.HttpClient) => HttpClient.HttpClient;
    /**
     * Scoped Undici-backed `HttpClient` that validates every resolved address at TCP connect time (`connect.lookup`)
     * under strict public-only rules, refusing failed lookups and redirects to disallowed targets.
     */
    readonly makePublicClient: (options?: {
      readonly httpsOnly?: boolean;
    }) => Effect.Effect<HttpClient.HttpClient, never, Scope.Scope>;
    /** Why `hostname` is refused (resolving DNS too); `None` when allowed. */
    readonly checkHost: (hostname: string) => Effect.Effect<Option.Option<string>>;
    /** Why `hostname` is refused under strict public-only rules (resolving DNS too); `None` when public. */
    readonly checkPublicHost: (hostname: string) => Effect.Effect<Option.Option<string>>;
  }
>()("@agx-hub/server/NetworkGuard") {}

export class InvalidAllowedNetwork extends Schema.TaggedError<InvalidAllowedNetwork>()("InvalidAllowedNetwork", {
  message: Schema.String,
}) {}

export class HostRefused extends Schema.TaggedError<HostRefused>()("HostRefused", {
  reason: Schema.String,
}) {
  override get message(): string {
    return this.reason;
  }
}

/** The exceptions to the guard. */
export interface Allowed {
  readonly networks: ReadonlyArray<IpNetwork.IpNetwork>;
  readonly hosts: ReadonlyArray<Host.DomainName>;
}

/** Each entry a network (`10.0.0.0/8`), one address (the network of just it), or a host name. */
export const parseAllowed = (entries: ReadonlyArray<string>): Result.Result<Allowed, InvalidAllowedNetwork> => {
  const networks: Array<IpNetwork.IpNetwork> = [];
  const hosts: Array<Host.DomainName> = [];
  for (const entry of entries) {
    const text = entry.trim();
    if (text === "") {
      continue;
    }
    const invalid = new InvalidAllowedNetwork({
      message: `AGX_HUB_ALLOWED_NETWORKS: ${text} is not an IP address, network or host name`,
    });
    if (text.includes("/")) {
      const network = IpNetwork.fromString(text);
      if (Result.isFailure(network)) {
        return Result.fail(invalid);
      }
      networks.push(network.success);
      continue;
    }
    const host = parseHost(text);
    if (Result.isFailure(host) || NetAddress.isScopedIpv6Literal(host.success)) {
      return Result.fail(invalid);
    }
    if (Host.isDomainName(host.success)) {
      hosts.push(Host.toRelative(host.success));
    } else {
      const address = NetAddress.toCanonical(host.success);
      networks.push(IpNetwork.fromAddressUnsafe(address, NetAddress.isIpv4Address(address) ? 32 : 128));
    }
  }
  return Result.succeed({ networks, hosts });
};
