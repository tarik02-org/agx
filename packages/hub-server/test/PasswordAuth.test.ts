import type * as Session from "@agx-hub/domain/Session";
import * as HubApi from "@agx-hub/domain/HubApi";
import { describe, expect, it } from "@effect/vitest";
import * as Clock from "effect/Clock";
import * as Mac from "effect/crypto/Mac";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import * as Cookies from "effect/http/Cookies";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as HttpServer from "effect/http/HttpServer";
import * as HttpApiClient from "effect/http-api/HttpApiClient";
import * as TestClock from "effect/testing/TestClock";
import * as Auth from "../src/Auth.ts";
import * as TestServer from "./TestServer.ts";

const baseUrl = HttpServer.addressFormattedWith((address) => Effect.succeed(address.replace("0.0.0.0", "127.0.0.1")));

/** The origin `AuthConfig.layerTest` trusts; Better Auth refuses state-changing requests from any other. */
const origin = "http://localhost:4380";

const password = "correct horse battery staple";

/** A JSON body for Better Auth's routes: its fields, and agx hub's admission fields. */
type Body = Readonly<Record<string, string | boolean>>;

interface Answer {
  readonly status: number;
  readonly body: unknown;
}

/** A browser: posts to Better Auth's routes and keeps the cookies they set. */
const makeBrowser = Effect.gen(function* () {
  const url = yield* baseUrl;
  const client = yield* HttpClient.HttpClient;
  const jar = yield* Ref.make(Cookies.empty);
  const post = (path: string, body: Body) =>
    Effect.gen(function* () {
      const cookies = yield* Ref.get(jar);
      const response = yield* client.execute(
        HttpClientRequest.post(`${url}/api/auth${path}`).pipe(
          HttpClientRequest.setHeaders({ origin, cookie: Cookies.toCookieHeader(cookies) }),
          HttpClientRequest.bodyJsonUnsafe(body),
        ),
      );
      yield* Ref.update(jar, (current) => Cookies.merge(current, response.cookies));
      const answer: Answer = { status: response.status, body: yield* response.json };
      return answer;
    });
  const api = Effect.flatMap(Ref.get(jar), (cookies) =>
    HttpApiClient.make(HubApi.HubApi, {
      transformClient: HttpClient.mapRequest(HttpClientRequest.setHeader("cookie", Cookies.toCookieHeader(cookies))),
    }),
  );
  return { post, api, signedIn: Effect.map(Ref.get(jar), hasSession) };
}).pipe(
  Effect.provide(FetchHttpClient.layer),
  Effect.provideService(FetchHttpClient.RequestInit, { redirect: "manual" }),
);

const hasSession = (cookies: Cookies.Cookies) =>
  Option.exists(Cookies.get(cookies, "better-auth.session_token"), (cookie) => cookie.value.length > 0);

const Code = Schema.Struct({ code: Schema.String });
const codeOf = (answer: Answer) => Option.getOrUndefined(Schema.decodeUnknownOption(Code)(answer.body))?.code;

/** Invites people as `owner`, through the API, answering each invitation's ID. */
const inviter = (owner: Session.UserId) =>
  Effect.gen(function* () {
    const cookie = yield* TestServer.signIn(owner);
    const api = yield* HttpApiClient.make(HubApi.HubApi, {
      transformClient: HttpClient.mapRequest(HttpClientRequest.setHeader("cookie", cookie)),
    });
    return (email: string) =>
      Effect.map(api.invitations.create({ payload: { email, role: "member" } }), (invitation) => invitation.id);
  });

const base32Alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
const base32Decode = (text: string): Uint8Array => {
  const bits = Array.from(text.toUpperCase(), (char) => char)
    .map((char) => base32Alphabet.indexOf(char).toString(2).padStart(5, "0"))
    .join("");
  return Uint8Array.from(bits.match(/.{8}/g) ?? [], (byte) => Number.parseInt(byte, 2));
};

/** The current 30-second TOTP step. Codes are taken for a step fixed once: a second reading may fall in the next. */
const currentStep = Effect.map(Clock.currentTimeMillis, (now) => Math.floor(now / 30_000));

/** The RFC 6238 code of `secret` (base32) for the 30-second `step`. */
const totp = (secret: string, step: number) =>
  Effect.gen(function* () {
    const mac = yield* Mac.Mac;
    const key = yield* Mac.key(Mac.hmacSha1, base32Decode(secret));
    const counter = new Uint8Array(8);
    new DataView(counter.buffer).setBigUint64(0, BigInt(step));
    const digest = yield* mac.sign(key, counter);
    const at = (digest.at(-1) ?? 0) & 0x0f;
    const binary =
      (((digest[at] ?? 0) & 0x7f) << 24) |
      ((digest[at + 1] ?? 0) << 16) |
      ((digest[at + 2] ?? 0) << 8) |
      (digest[at + 3] ?? 0);
    return String(binary % 1_000_000).padStart(6, "0");
  }).pipe(Effect.provide(Mac.layerWebCrypto.pipe(Layer.provide(SecureRandom.layerWebCrypto))));

const Enabled = Schema.Struct({ totpURI: Schema.String, backupCodes: Schema.Array(Schema.String) });

describe("password sign-up", () => {
  it.layer(TestServer.layer)((it) => {
    it.effect("is refused without an invitation, with another address's, and with a used or expired one", () =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const owner = yield* TestServer.seedUser("pw-owner", {
          organization: { id: "org-pw", name: "Passwords", role: "owner" },
        });
        const invite = yield* inviter(owner);
        const browser = yield* makeBrowser;
        const signUp = (email: string, extra: Body = {}) =>
          browser.post(Auth.signUpPath, { email, name: "Invitee", password, ...extra });

        const invited = yield* invite("invitee@example.com");
        // An invited address is not enough: whoever types it needs the link.
        const bare = yield* signUp("invitee@example.com");
        expect(bare.status).toBe(403);
        expect(codeOf(bare)).toBe("invitation_required");
        expect((yield* signUp("other@example.com", { invitationId: invited })).status).toBe(403);
        expect((yield* signUp("invitee@example.com", { invitationId: "nope" })).status).toBe(403);
        expect((yield* signUp("invitee@example.com", { bootstrapToken: "x".repeat(40) })).status).toBe(403);

        const expired = yield* invite("late@example.com");
        yield* sql`UPDATE invitations SET expires_at = now() - interval '1 minute' WHERE id = ${expired}`;
        expect((yield* signUp("late@example.com", { invitationId: expired })).status).toBe(403);

        const canceled = yield* invite("canceled@example.com");
        yield* sql`UPDATE invitations SET status = 'canceled' WHERE id = ${canceled}`;
        expect((yield* signUp("canceled@example.com", { invitationId: canceled })).status).toBe(403);

        expect((yield* signUp("invitee@example.com", { invitationId: invited, password: "too short" })).status).toBe(
          400,
        );
        const created = yield* signUp("Invitee@Example.com", { invitationId: invited });
        expect(created.status).toBe(200);
        expect(yield* browser.signedIn).toBe(true);
        const api = yield* browser.api;
        yield* api.invitations.accept({ params: { invitationId: invited } });
        expect((yield* api.session.me()).organization).toMatchObject({ id: "org-pw", role: "member" });

        // The invitation is accepted now: it creates no second account.
        const again = yield* makeBrowser;
        expect(
          (yield* again.post(Auth.signUpPath, {
            email: "invitee@example.com",
            name: "Again",
            password,
            invitationId: invited,
          })).status,
        ).toBe(403);
      }),
    );

    it.effect("asks for a second factor once TOTP is on, and takes each code and backup code once", () =>
      Effect.gen(function* () {
        const owner = yield* TestServer.seedUser("totp-owner", {
          organization: { id: "org-totp", name: "TOTP", role: "owner" },
        });
        const invite = yield* inviter(owner);
        const invited = yield* invite("totp@example.com");
        const browser = yield* makeBrowser;
        yield* browser.post(Auth.signUpPath, {
          email: "totp@example.com",
          name: "Totp",
          password,
          invitationId: invited,
        });

        const enabled = yield* browser.post("/two-factor/enable", { password });
        expect(enabled.status).toBe(200);
        const { totpURI, backupCodes } = yield* Schema.decodeUnknownEffect(Enabled)(enabled.body);
        const secret = new URL(totpURI).searchParams.get("secret") ?? "";
        const step = yield* currentStep;
        const enabling = yield* totp(secret, step);
        expect((yield* browser.post("/two-factor/verify-totp", { code: enabling })).status).toBe(200);

        const signIn = () =>
          Effect.gen(function* () {
            const fresh = yield* makeBrowser;
            const answer = yield* fresh.post("/sign-in/email", { email: "totp@example.com", password });
            expect(answer.status).toBe(200);
            expect(answer.body).toMatchObject({ twoFactorRedirect: true });
            expect(yield* fresh.signedIn).toBe(false);
            return fresh;
          });

        const first = yield* signIn();
        const valid = new Set([
          yield* totp(secret, step - 1),
          enabling,
          yield* totp(secret, step + 1),
          yield* totp(secret, step + 2),
        ]);
        const wrong = ["000000", "111111", "222222", "333333", "444444"].find((code) => !valid.has(code)) ?? "";
        expect((yield* first.post("/two-factor/verify-totp", { code: wrong })).status).toBe(401);
        expect(yield* first.signedIn).toBe(false);
        // The code that turned TOTP on is spent; the next step's is still good.
        expect((yield* first.post("/two-factor/verify-totp", { code: enabling })).status).toBe(401);
        const next = yield* totp(secret, step + 1);
        expect((yield* first.post("/two-factor/verify-totp", { code: next })).status).toBe(200);
        expect(yield* first.signedIn).toBe(true);
        const replayed = yield* signIn();
        expect((yield* replayed.post("/two-factor/verify-totp", { code: next })).status).toBe(401);

        const backupCode = backupCodes[0] ?? "";
        const byBackup = yield* signIn();
        expect((yield* byBackup.post("/two-factor/verify-backup-code", { code: backupCode })).status).toBe(200);
        expect(yield* byBackup.signedIn).toBe(true);
        const reused = yield* signIn();
        expect((yield* reused.post("/two-factor/verify-backup-code", { code: backupCode })).status).toBe(401);
        expect(yield* reused.signedIn).toBe(false);

        // Turning TOTP off takes a code besides the password.
        expect((yield* first.post("/two-factor/disable", { password })).status).toBe(400);
        expect((yield* first.post("/two-factor/disable", { password, code: wrong })).status).toBe(401);
        expect((yield* first.post("/two-factor/disable", { password, code: backupCodes[1] ?? "" })).status).toBe(200);
        const plain = yield* makeBrowser;
        const answer = yield* plain.post("/sign-in/email", { email: "totp@example.com", password });
        expect(answer.body).not.toMatchObject({ twoFactorRedirect: true });
        expect(yield* plain.signedIn).toBe(true);
      }).pipe(TestClock.withLive),
    );
  });
});

const bootstrapToken = "bootstrap-token-bootstrap-token-0123456789";

describe("bootstrap token", () => {
  it("matches only the token itself", () => {
    const token = Redacted.make(bootstrapToken);
    expect(Auth.tokenMatches(token, bootstrapToken)).toBe(true);
    expect(Auth.tokenMatches(token, `${bootstrapToken}x`)).toBe(false);
    expect(Auth.tokenMatches(token, bootstrapToken.slice(0, -1))).toBe(false);
    expect(Auth.tokenMatches(token, "")).toBe(false);
  });

  it.layer(
    TestServer.layerWith({
      bootstrapToken: Option.some(Redacted.make(bootstrapToken)),
      bootstrapEmail: Option.some("founder@example.com"),
      organizationName: "Founders Inc",
    }),
  )((it) => {
    it.effect("creates the first owner and their organization once", () =>
      Effect.gen(function* () {
        const browser = yield* makeBrowser;
        const signUp = (email: string, token: string) =>
          browser.post(Auth.signUpPath, { email, name: "Founder", password, bootstrapToken: token });

        expect((yield* signUp("founder@example.com", `${bootstrapToken.slice(0, -1)}x`)).status).toBe(403);
        // The token sets up the address AGX_HUB_BOOTSTRAP_EMAIL names, when it names one.
        expect((yield* signUp("someone@example.com", bootstrapToken)).status).toBe(403);
        expect((yield* signUp("founder@example.com", bootstrapToken)).status).toBe(200);
        const me = yield* (yield* browser.api).session.me();
        expect(me.organization).toMatchObject({ name: "Founders Inc", slug: "founders-inc", role: "owner" });

        const second = yield* makeBrowser;
        expect(
          (yield* second.post(Auth.signUpPath, {
            email: "founder@example.com",
            name: "Again",
            password,
            bootstrapToken,
          })).status,
        ).toBe(403);
      }),
    );
  });
});

describe("sign-in rate limit", () => {
  it.layer(TestServer.layerWith({ rateLimit: true }))((it) => {
    it.effect("counts by the address a request came from, whatever X-Forwarded-For it sends", () =>
      Effect.gen(function* () {
        const url = yield* baseUrl;
        const client = yield* HttpClient.HttpClient;
        const attempt = (forwardedFor: string) =>
          client
            .execute(
              HttpClientRequest.post(`${url}/api/auth/sign-in/email`).pipe(
                HttpClientRequest.setHeaders({ origin, "x-forwarded-for": forwardedFor }),
                HttpClientRequest.bodyJsonUnsafe({ email: "nobody@example.com", password }),
              ),
            )
            .pipe(Effect.map((response) => response.status));
        const statuses = yield* Effect.forEach(["192.0.2.1", "192.0.2.2", "192.0.2.3", "192.0.2.4"], attempt);
        expect(statuses).toEqual([401, 401, 401, 429]);
      }).pipe(Effect.provide(FetchHttpClient.layer)),
    );
  });
});
