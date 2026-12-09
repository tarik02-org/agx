// @effect-diagnostics unstableApiUsage:off experimentalApiUsage:off
// A static resolver and literal addresses, as `NetworkGuard` itself uses them.
import { McpHttpLive } from "@agx-hub/mcp/McpHttpLive";
import * as McpOAuth from "@agx-hub/mcp/McpOAuth";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Result from "effect/Result";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";
import * as Dns from "effect/net/Dns";
import * as NetAddress from "effect/net/NetAddress";
import * as NetworkGuard from "../src/NetworkGuard.ts";
import { makeNetworkGuard } from "../src/NetworkGuardLive.ts";
import * as FakeUpstreams from "./FakeUpstreams.ts";

const guarded = (allowed: ReadonlyArray<string>) =>
  Effect.gen(function* () {
    const guard = yield* makeNetworkGuard(yield* Effect.fromResult(NetworkGuard.parseAllowed(allowed)));
    return guard.guard(yield* HttpClient.HttpClient);
  });

const layerDns = Dns.layerStatic({
  hosts: { "metadata.test": ["169.254.169.254"], "fake-ip.test": ["198.18.0.7"] },
}).pipe(Layer.orDie);

const isInternal = (text: string) => NetworkGuard.isInternalAddress(Result.getOrThrow(NetAddress.ipFromString(text)));

describe("NetworkGuard", () => {
  it("tells internal addresses from public ones", () => {
    const internal = [
      "127.0.0.1",
      "10.1.2.3",
      "172.16.0.1",
      "192.168.1.1",
      "169.254.169.254",
      "100.64.0.1",
      "0.0.0.0",
      "224.0.0.1",
      "::1",
      "::",
      "fd00::1",
      "fe80::1",
      "::ffff:127.0.0.1",
      "::ffff:a9fe:a9fe",
    ];
    const external = ["8.8.8.8", "172.32.0.1", "100.128.0.1", "2001:4860:4860::8888", "::ffff:8.8.8.8"];
    expect(internal.filter((text) => !isInternal(text))).toEqual([]);
    expect(external.filter(isInternal)).toEqual([]);
  });

  it("rejects allowed entries that are not an address, network or host name", () => {
    expect(Result.isFailure(NetworkGuard.parseAllowed(["10.0.0.0/33"]))).toBe(true);
    expect(Result.isFailure(NetworkGuard.parseAllowed(["not a host"]))).toBe(true);
    expect(NetworkGuard.parseAllowed([" 10.0.0.0/8 ", "", "fd00::1", "Example.COM"])).toEqual(
      Result.succeed({ networks: [expect.anything(), expect.anything()], hosts: ["example.com"] }),
    );
  });

  it.layer(Layer.mergeAll(FakeUpstreams.layer, McpHttpLive.pipe(Layer.provideMerge(FetchHttpClient.layer)), layerDns))(
    (it) => {
      it.effect("refuses internal addresses and names resolving to them, unless they are allowed", () =>
        Effect.gen(function* () {
          const origin = yield* FakeUpstreams.Origin;
          const closed = yield* guarded([]);
          const literal = yield* closed.get(`${origin}/up/alpha/mcp`).pipe(Effect.flip);
          expect(literal.message).toContain("127.0.0.1 is not a public address");
          const local = yield* closed.get("http://api.localhost/").pipe(Effect.flip);
          expect(local.message).toContain("api.localhost is not a public address");
          const resolved = yield* closed.get("http://metadata.test/latest").pipe(Effect.flip);
          expect(resolved.message).toContain("metadata.test resolves to 169.254.169.254");

          const open = yield* guarded(["127.0.0.0/8"]);
          const answered = yield* open.get(`${origin}/.well-known/oauth-authorization-server/as`);
          expect(answered.status).toBe(200);
        }),
      );

      it.effect("lets through allowed networks and host names, and nothing else", () =>
        Effect.gen(function* () {
          const origin = yield* FakeUpstreams.Origin;
          const port = new URL(origin).port;
          const byNetwork = yield* guarded(["198.18.0.0/15", "127.0.0.1"]);
          const fakeIp = yield* byNetwork.get("http://fake-ip.test/").pipe(Effect.flip);
          expect(fakeIp.message).not.toContain("not a public address");
          const answered = yield* byNetwork.get(`${origin}/.well-known/oauth-authorization-server/as`);
          expect(answered.status).toBe(200);
          const metadata = yield* byNetwork.get("http://metadata.test/latest").pipe(Effect.flip);
          expect(metadata.message).toContain("metadata.test resolves to 169.254.169.254");

          const byHost = yield* guarded(["LocalHost."]);
          const named = yield* byHost.get(`http://localhost:${port}/.well-known/oauth-authorization-server/as`);
          expect(named.status).toBe(200);
          const literal = yield* byHost.get(`${origin}/up/alpha/mcp`).pipe(Effect.flip);
          expect(literal.message).toContain("127.0.0.1 is not a public address");
          const subdomain = yield* byHost.get("http://api.localhost/").pipe(Effect.flip);
          expect(subdomain.message).toContain("api.localhost is not a public address");
          const other = yield* byHost.get("http://fake-ip.test/").pipe(Effect.flip);
          expect(other.message).toContain("fake-ip.test resolves to 198.18.0.7");
        }),
      );

      it.effect("discovery refuses protected resource metadata for another resource", () =>
        Effect.gen(function* () {
          const origin = yield* FakeUpstreams.Origin;
          const failure = yield* McpOAuth.discover(`${origin}/up/misnamed/mcp`).pipe(Effect.flip);
          expect(failure.step).toBe("discovery");
          expect(failure.description).toContain("https://elsewhere.example/mcp");

          const { discovery, published } = yield* McpOAuth.discover(`${origin}/up/secure/mcp`);
          expect(published).toBe(true);
          expect(discovery.resource).toBe(`${origin}/up/secure/mcp`);
        }),
      );
    },
  );
});
