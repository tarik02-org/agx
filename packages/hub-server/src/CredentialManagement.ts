/**
 * Managing credentials directly: the organization's and teams' shared ones, which owners and admins change, and a
 * member's own, each changed by its owner. Connections are made through their server (`UpstreamConnections`).
 */
import * as Context from "effect/Context";
import type * as UpstreamCredentials from "./UpstreamCredentials.ts";

export class CredentialManagement extends Context.Service<
  CredentialManagement,
  Pick<UpstreamCredentials.UpstreamCredentials["Service"], "list" | "create" | "update" | "remove" | "authorize">
>()("@agx-hub/server/CredentialManagement") {}
