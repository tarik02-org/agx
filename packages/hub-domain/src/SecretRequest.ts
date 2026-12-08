/**
 * Secret requests: one-time links to the page where a user pastes a token or headers for their own connection to an
 * MCP server. A harness asks for one (`hub_connect`) instead of taking the secret as an argument, so the secret goes
 * from the user's browser to agx hub and never through the model. A link is bound to the user and server it was made
 * for, expires after a few minutes, and works once.
 */
import * as Schema from "effect/Schema";
import * as Resource from "./Resource.ts";

export const SecretRequestId = Schema.String.check(Schema.isPattern(/^sec_[A-Za-z0-9_-]+$/)).pipe(
  Schema.brand("SecretRequestId"),
);
export type SecretRequestId = typeof SecretRequestId.Type;

/** What the user pastes: a bearer token, or headers. */
export const SecretKind = Schema.Literals(["bearer", "headers"]);
export type SecretKind = typeof SecretKind.Type;

export const SecretRequest = Schema.Struct({
  id: SecretRequestId,
  resourceId: Resource.ResourceId,
  serverName: Schema.String,
  serverUrl: Schema.String,
  /** The user's connection the secret is for. */
  connection: Resource.ConnectionName,
  kind: SecretKind,
  expiresAt: Schema.DateTimeUtcFromString,
  /** `open` until the secret is entered or the link expires. */
  status: Schema.Literals(["open", "used", "expired"]),
});
export interface SecretRequest extends Schema.Schema.Type<typeof SecretRequest> {}

export class SecretRequestNotFound extends Schema.TaggedError<SecretRequestNotFound>()(
  "SecretRequestNotFound",
  { requestId: Schema.String },
  { httpApiStatus: 404 },
) {}

/** The link was used already or expired; the harness asks for a new one. */
export class SecretRequestClosed extends Schema.TaggedError<SecretRequestClosed>()(
  "SecretRequestClosed",
  { requestId: Schema.String, status: Schema.Literals(["used", "expired"]) },
  { httpApiStatus: 410 },
) {
  override get message(): string {
    return this.status === "used"
      ? "This link was used already; ask your agent for a new one"
      : "This link expired; ask your agent for a new one";
  }
}
