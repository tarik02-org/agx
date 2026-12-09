import type * as HubApi from "@agx-hub/domain/HubApi";
import * as Context from "effect/Context";
import type * as HttpApiClient from "effect/http-api/HttpApiClient";

/** The typed client of the agx hub HTTP API. Requests are relative, so they go to the origin that served the app. */
export class HubClient extends Context.Service<HubClient, HttpApiClient.ForApi<typeof HubApi.HubApi>>()(
  "@agx-hub/web/api/HubClient",
) {}
