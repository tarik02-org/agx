import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import { AuthConfig } from "./AuthConfig.ts";

export const AuthConfigTest = (overrides: Partial<AuthConfig["Service"]> = {}) =>
  Layer.succeed(
    AuthConfig,
    AuthConfig.of({
      publicUrl: new URL("http://localhost:4380"),
      secret: Redacted.make("test-secret-test-secret-test-secret-0123"),
      bootstrapEmail: Option.none(),
      bootstrapToken: Option.none(),
      passwordAuth: true,
      rateLimit: false,
      organizationName: "test",
      providers: [],
      trustedOrigins: [],
      trustedProxies: [],
      ...overrides,
    }),
  );
