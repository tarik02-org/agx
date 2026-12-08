// @effect-diagnostics unstableApiUsage:off experimentalApiUsage:off
// The address predicates and the resolver are marked unstable or experimental; they are what Effect has for this, and
// `AuthConfig` matches trusted proxies with them already.
/**
 * Keeps requests to member-named URLs (probing an MCP server, OAuth discovery and its authorization server) off
 * agx hub's own network: loopback, private, link-local and other non-public addresses are refused, by the URL's host
 * and by every address its name resolves to, on each redirect too. `AGX_HUB_ALLOWED_NETWORKS` names exceptions: a
 * network lets the addresses in it through, a host name lets that name through whatever it resolves to. A list rather
 * than an off switch, because the need is usually narrow: upstream servers on the deployment's own network, or a host
 * whose fake-IP DNS proxy answers public names with addresses in a reserved range.
 *
 * The name is resolved apart from the connection, so a name that answers differently the second time (DNS rebinding)
 * gets through; pinning the address would need a connector of agx hub's own under `fetch`.
 */
import * as Config from "effect/Config";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientError from "effect/http/HttpClientError";
import type * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as Dns from "effect/net/Dns";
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
const parseHost = (hostname: string) => Host.hostFromString(hostname.replace(/^\[(.*)\]$/, "$1"));

export class NetworkGuard extends Context.Service<
  NetworkGuard,
  {
    /** `client` refusing internal addresses outside the allowed ones, redirects included. */
    readonly guard: (client: HttpClient.HttpClient) => HttpClient.HttpClient;
  }
>()("@agx-hub/server/NetworkGuard") {}

export class InvalidAllowedNetwork extends Schema.TaggedError<InvalidAllowedNetwork>()("InvalidAllowedNetwork", {
  message: Schema.String,
}) {}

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

const refused = (request: HttpClientRequest.HttpClientRequest, description: string) =>
  new HttpClientError.HttpClientError({ reason: new HttpClientError.TransportError({ request, description }) });

export const make = Effect.fn("NetworkGuard.make")(function* (allowed: Allowed) {
  const dns = yield* Dns.Dns;

  const isRefused = (address: NetAddress.IpAddress) =>
    isInternalAddress(address) &&
    !allowed.networks.some((network) => IpNetwork.contains(network, NetAddress.toCanonical(address)));

  /** Why a host may not be reached, if it may not. */
  const refusal = Effect.fn("NetworkGuard.refusal")(function* (hostname: string) {
    const parsed = parseHost(hostname);
    if (Result.isFailure(parsed)) {
      return Option.some(`${hostname} is not a host name`);
    }
    const host = parsed.success;
    if (NetAddress.isScopedIpv6Literal(host)) {
      return Option.some(`${hostname} is not a public address`);
    }
    if (Host.isDomainName(host)) {
      if (allowed.hosts.includes(Host.toRelative(host))) {
        return Option.none();
      }
      if (host === "localhost" || host.endsWith(".localhost")) {
        return Option.some(`${hostname} is not a public address`);
      }
      // A failed lookup leaves the request to fail on its own.
      const addresses = yield* dns.lookup(host, undefined).pipe(Effect.orElseSucceed(() => []));
      return Option.map(
        Option.fromUndefinedOr(addresses.find(isRefused)),
        (address) => `${hostname} resolves to ${NetAddress.formatIp(address)}, not a public address`,
      );
    }
    return isRefused(host) ? Option.some(`${hostname} is not a public address`) : Option.none();
  });

  const guard = (client: HttpClient.HttpClient): HttpClient.HttpClient => {
    // Checked as each request (redirects included) is sent, which is why `fetch` must not follow redirects itself.
    const checked = HttpClient.transform(client, (response, request) =>
      Effect.gen(function* () {
        const reason = yield* refusal(new URL(request.url).hostname);
        if (Option.isSome(reason)) {
          return yield* refused(request, reason.value);
        }
        return yield* response.pipe(Effect.provideService(FetchHttpClient.RequestInit, { redirect: "manual" }));
      }),
    );
    return HttpClient.followRedirects(checked);
  };

  return NetworkGuard.of({ guard });
});

/** `AGX_HUB_ALLOWED_NETWORKS`, comma-separated (default none). */
export const layer: Layer.Layer<NetworkGuard, Config.ConfigError | InvalidAllowedNetwork, Dns.Dns> = Layer.effect(
  NetworkGuard,
  Effect.gen(function* () {
    const entries = yield* Config.Array(Schema.String, "AGX_HUB_ALLOWED_NETWORKS").pipe(Config.withDefault([]));
    return yield* make(yield* Effect.fromResult(parseAllowed(entries)));
  }),
);
