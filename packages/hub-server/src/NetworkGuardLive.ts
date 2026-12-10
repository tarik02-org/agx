import * as NodeHttpClient from "@effect/platform-node/NodeHttpClient";
import * as Cause from "effect/Cause";
import * as Config from "effect/Config";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientError from "effect/http/HttpClientError";
import type * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as Dns from "effect/net/Dns";
import * as Host from "effect/net/Host";
import * as IpNetwork from "effect/net/IpNetwork";
import * as NetAddress from "effect/net/NetAddress";
import { HostRefused, NetworkGuard, isInternalAddress, parseAllowed, parseHost } from "./NetworkGuard.ts";
import type { Allowed, InvalidAllowedNetwork } from "./NetworkGuard.ts";

const publicOnly: Allowed = { networks: [], hosts: [] };

const refused = (request: HttpClientRequest.HttpClientRequest, description: string) =>
  new HttpClientError.HttpClientError({ reason: new HttpClientError.TransportError({ request, description }) });

const isRefusedWith = (policy: Allowed) => (address: NetAddress.IpAddress) =>
  isInternalAddress(address) &&
  !policy.networks.some((network) => IpNetwork.contains(network, NetAddress.toCanonical(address)));

const toLookupAddress = (address: NetAddress.IpAddress) => ({
  address: NetAddress.formatIp(address),
  family: NetAddress.isIpv4Address(address) ? 4 : 6,
});

const lookupError = (message: string, code: string) => Object.assign(new Error(message), { code });

export interface CheckedLookupOptions {
  readonly family?: number | string | undefined;
  readonly all?: boolean | undefined;
}

export type CheckedLookupAddress = { readonly address: string; readonly family: number };

export type CheckedLookupCallback = (
  err: Error | null,
  address: string | Array<CheckedLookupAddress>,
  family?: number,
) => void;

/**
 * Builds the `connect.lookup` callback used by `makePublicClient`: resolves and validates every IP through `check`
 * right before TCP connect, failing closed on lookup errors or any non-public address.
 */
export const makeCheckedLookup =
  (
    check: (hostname: string) => Effect.Effect<ReadonlyArray<NetAddress.IpAddress>, HostRefused>,
    runCallback: <A, E>(
      effect: Effect.Effect<A, E>,
      options?: { readonly onExit: (exit: Exit.Exit<A, E>) => void },
    ) => () => void,
  ) =>
  (hostname: string, lookupOptions: CheckedLookupOptions | undefined, callback: CheckedLookupCallback): void => {
    const wantAll = lookupOptions?.all === true;
    const emptyResult = wantAll ? [] : "";
    runCallback(check(hostname), {
      onExit: (exit) => {
        if (Exit.isFailure(exit)) {
          const err = Cause.findErrorOption(exit.cause);
          callback(
            lookupError(
              Option.match(err, {
                onNone: () => `${hostname} could not be resolved`,
                onSome: (failure) => failure.reason,
              }),
              "EACCES",
            ),
            emptyResult,
          );
          return;
        }
        const family = lookupOptions?.family;
        const entries = exit.value
          .map(toLookupAddress)
          .filter((entry) => (family === 4 || family === 6 ? entry.family === family : true));
        const [first] = entries;
        if (first === undefined) {
          callback(lookupError(`${hostname} could not be resolved`, "ENOTFOUND"), emptyResult);
          return;
        }
        if (wantAll) {
          callback(null, entries);
        } else {
          callback(null, first.address, first.family);
        }
      },
    });
  };

const guardWith =
  (check: (hostname: string) => Effect.Effect<Option.Option<string>>) =>
  (client: HttpClient.HttpClient): HttpClient.HttpClient => {
    // Checked as each request (redirects included) is sent, which is why `fetch` must not follow redirects itself.
    const checked = HttpClient.transform(client, (response, request) =>
      Effect.gen(function* () {
        const parsed = URL.parse(request.url);
        if (parsed === null) {
          return yield* refused(request, "Invalid URL");
        }
        const reason = yield* check(parsed.hostname);
        if (Option.isSome(reason)) {
          return yield* refused(request, reason.value);
        }
        return yield* response.pipe(Effect.provideService(FetchHttpClient.RequestInit, { redirect: "manual" }));
      }),
    );
    return HttpClient.followRedirects(checked);
  };

/**
 * Enforces `httpsOnly` (when set), rejects literal internal/scoped-IPv6 addresses before dialing (since Node's
 * `net.connect` skips `lookup` for IP literals), and re-runs the checks on every redirect hop.
 */
export const wrapPublicHttpClient = (
  base: HttpClient.HttpClient,
  options: { readonly httpsOnly?: boolean } = {},
): HttpClient.HttpClient => {
  const checked = HttpClient.transform(base, (response, request) =>
    Effect.gen(function* () {
      const parsed = URL.parse(request.url);
      if (parsed === null) {
        return yield* refused(request, "Invalid URL");
      }
      if (options.httpsOnly === true && parsed.protocol !== "https:") {
        return yield* refused(request, "Callback URL must use https");
      }
      const hostParsed = parseHost(parsed.hostname);
      if (Result.isFailure(hostParsed)) {
        return yield* refused(request, `${parsed.hostname} is not a host name`);
      }
      if (NetAddress.isScopedIpv6Literal(hostParsed.success)) {
        return yield* refused(request, `${parsed.hostname} is not a public address`);
      }
      if (!Host.isDomainName(hostParsed.success) && isRefusedWith(publicOnly)(hostParsed.success)) {
        return yield* refused(request, `${parsed.hostname} is not a public address`);
      }
      return yield* response;
    }),
  );
  return HttpClient.followRedirects(checked);
};

export const makeNetworkGuard = Effect.fn("makeNetworkGuard")(function* (allowed: Allowed) {
  const dns = yield* Dns.Dns;

  /**
   * Resolves and validates every IP for `hostname` under `policy`, failing closed when DNS resolution fails or returns
   * no addresses, or when any resolved address is non-public and not allowed by `policy`.
   */
  const resolveChecked = (policy: Allowed) =>
    Effect.fn("NetworkGuard.resolveChecked")(function* (
      hostname: string,
    ): Effect.fn.Return<ReadonlyArray<NetAddress.IpAddress>, HostRefused> {
      const parsed = parseHost(hostname);
      if (Result.isFailure(parsed)) {
        return yield* new HostRefused({ reason: `${hostname} is not a host name` });
      }
      const host = parsed.success;
      if (NetAddress.isScopedIpv6Literal(host)) {
        return yield* new HostRefused({ reason: `${hostname} is not a public address` });
      }
      const refusedIp = isRefusedWith(policy);
      if (Host.isDomainName(host)) {
        const explicitlyAllowed = policy.hosts.includes(Host.toRelative(host));
        if (!explicitlyAllowed && (host === "localhost" || host.endsWith(".localhost"))) {
          return yield* new HostRefused({ reason: `${hostname} is not a public address` });
        }
        const lookup = yield* dns.lookup(host, undefined).pipe(Effect.result);
        if (Result.isFailure(lookup) || lookup.success.length === 0) {
          return yield* new HostRefused({ reason: `${hostname} could not be resolved` });
        }
        const addresses = lookup.success;
        if (!explicitlyAllowed) {
          const bad = addresses.find(refusedIp);
          if (bad !== undefined) {
            return yield* new HostRefused({
              reason: `${hostname} resolves to ${NetAddress.formatIp(bad)}, not a public address`,
            });
          }
        }
        return addresses;
      }
      if (refusedIp(host)) {
        return yield* new HostRefused({ reason: `${hostname} is not a public address` });
      }
      return [host];
    });

  /** Why a host may not be reached under `policy`, if it may not. */
  const refusalWith = (policy: Allowed) =>
    Effect.fn("NetworkGuard.refusal")(function* (hostname: string) {
      const parsed = parseHost(hostname);
      if (Result.isFailure(parsed)) {
        return Option.some(`${hostname} is not a host name`);
      }
      const host = parsed.success;
      if (Host.isDomainName(host) && policy.hosts.includes(Host.toRelative(host))) {
        return Option.none();
      }
      const resolved = yield* resolveChecked(policy)(hostname).pipe(Effect.result);
      return Result.isFailure(resolved) ? Option.some(resolved.failure.reason) : Option.none();
    });

  const makePublicClient = (
    options: { readonly httpsOnly?: boolean } = {},
  ): Effect.Effect<HttpClient.HttpClient, never, Scope.Scope> =>
    Effect.gen(function* () {
      const checkPublic = resolveChecked(publicOnly);
      const runCallback = Effect.runCallbackWith(yield* Effect.context<never>());
      const lookup = makeCheckedLookup(checkPublic, runCallback);
      // Undici's `Agent` does not follow redirects unless configured with a redirect interceptor, so
      // `HttpClient.followRedirects` inside `wrapPublicHttpClient` re-validates every hop.
      const dispatcher = yield* NodeHttpClient.makeDispatcherOptions({
        connect: {
          lookup: (hostname, lookupOptions, callback) => lookup(hostname, lookupOptions, callback),
        },
      });
      const base = yield* NodeHttpClient.makeUndici.pipe(Effect.provideService(NodeHttpClient.Dispatcher, dispatcher));
      return wrapPublicHttpClient(base, options);
    });

  const checkHost = refusalWith(allowed);
  const checkPublicHost = refusalWith(publicOnly);

  return NetworkGuard.of({
    guard: guardWith(checkHost),
    guardPublic: guardWith(checkPublicHost),
    makePublicClient,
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
