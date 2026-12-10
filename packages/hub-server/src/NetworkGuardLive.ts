import * as Config from "effect/Config";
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
import { NetworkGuard, isInternalAddress, parseAllowed, parseHost } from "./NetworkGuard.ts";
import type { Allowed, InvalidAllowedNetwork } from "./NetworkGuard.ts";

const refused = (request: HttpClientRequest.HttpClientRequest, description: string) =>
  new HttpClientError.HttpClientError({ reason: new HttpClientError.TransportError({ request, description }) });

const isRefusedWith = (policy: Allowed) => (address: NetAddress.IpAddress) =>
  isInternalAddress(address) &&
  !policy.networks.some((network) => IpNetwork.contains(network, NetAddress.toCanonical(address)));

const guardWith =
  (check: (hostname: string) => Effect.Effect<Option.Option<string>>) =>
  (client: HttpClient.HttpClient): HttpClient.HttpClient => {
    // Checked as each request (redirects included) is sent, which is why `fetch` must not follow redirects itself.
    const checked = HttpClient.transform(client, (response, request) =>
      Effect.gen(function* () {
        const reason = yield* check(new URL(request.url).hostname);
        if (Option.isSome(reason)) {
          return yield* refused(request, reason.value);
        }
        return yield* response.pipe(Effect.provideService(FetchHttpClient.RequestInit, { redirect: "manual" }));
      }),
    );
    return HttpClient.followRedirects(checked);
  };

export const makeNetworkGuard = Effect.fn("makeNetworkGuard")(function* (allowed: Allowed) {
  const dns = yield* Dns.Dns;

  /** Why a host may not be reached under `policy`, if it may not. */
  const refusalWith = (policy: Allowed) =>
    Effect.fn("NetworkGuard.refusal")(function* (hostname: string) {
      const parsed = parseHost(hostname);
      if (Result.isFailure(parsed)) {
        return Option.some(`${hostname} is not a host name`);
      }
      const host = parsed.success;
      if (NetAddress.isScopedIpv6Literal(host)) {
        return Option.some(`${hostname} is not a public address`);
      }
      const refusedIp = isRefusedWith(policy);
      if (Host.isDomainName(host)) {
        if (policy.hosts.includes(Host.toRelative(host))) {
          return Option.none();
        }
        if (host === "localhost" || host.endsWith(".localhost")) {
          return Option.some(`${hostname} is not a public address`);
        }
        // A failed lookup leaves the request to fail on its own.
        const addresses = yield* dns.lookup(host, undefined).pipe(Effect.orElseSucceed(() => []));
        return Option.map(
          Option.fromUndefinedOr(addresses.find(refusedIp)),
          (address) => `${hostname} resolves to ${NetAddress.formatIp(address)}, not a public address`,
        );
      }
      return refusedIp(host) ? Option.some(`${hostname} is not a public address`) : Option.none();
    });

  const checkHost = refusalWith(allowed);
  const checkPublicHost = refusalWith({ networks: [], hosts: [] });

  return NetworkGuard.of({
    guard: guardWith(checkHost),
    guardPublic: guardWith(checkPublicHost),
    checkHost,
    checkPublicHost,
  });
});

/** `AGX_HUB_ALLOWED_NETWORKS`, comma-separated (default none). */
export const NetworkGuardLive: Layer.Layer<NetworkGuard, Config.ConfigError | InvalidAllowedNetwork, Dns.Dns> =
  Layer.effect(
    NetworkGuard,
    Effect.gen(function* () {
      const entries = yield* Config.Array(Schema.String, "AGX_HUB_ALLOWED_NETWORKS").pipe(Config.withDefault([]));
      return yield* makeNetworkGuard(yield* Effect.fromResult(parseAllowed(entries)));
    }),
  );
