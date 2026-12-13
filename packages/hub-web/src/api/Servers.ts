import type * as Credential from "@agx-hub/domain/Credential";
import * as Resource from "@agx-hub/domain/Resource";
import * as ServerProbe from "@agx-hub/domain/ServerProbe";
import * as Effect from "effect/Effect";
import { HubClient } from "./HubClient.ts";

type McpSpec = typeof Resource.ResourceSpec.cases.McpServer.Type;

/** What the first step of adding a server asks: the URL (checked by `probe`), a name, an ID and labels. */
export interface ServerStep {
  readonly url: string;
  readonly name: string;
  readonly id: string;
  readonly labels: ReadonlyArray<string>;
  /** What agx hub found at the URL, if it found anything: its instructions and auth suggest the server's. */
  readonly probe: ServerProbe.ProbeResult | null;
}

/**
 * Saves the first step of adding a server: a new unfinished server only its creator sees (`draft`), or, going back to
 * it, the one being set up, keeping the auth and policy chosen since. Answers the server's ID.
 */
export const saveServerStep = Effect.fn("Servers.saveServerStep")(function* (
  draft: { readonly resource: Resource.Resource; readonly spec: McpSpec } | undefined,
  step: ServerStep,
) {
  const api = yield* HubClient;
  const base = { url: step.url.trim(), policy: Resource.defaultPolicy };
  if (draft === undefined) {
    const created = yield* api.resources.create({
      payload: {
        id: Resource.ResourceId.make(step.id),
        name: step.name.trim(),
        description: step.probe?.server?.instructions?.slice(0, 2000).split("\n")[0] ?? "",
        spec: Resource.ResourceSpec.cases.McpServer.make({ ...base, auth: ServerProbe.suggestedAuth(step.probe) }),
        labels: step.labels,
        personal: true,
        draft: true,
      },
    });
    return created.id;
  }
  const updated = yield* api.resources.update({
    params: { resourceId: draft.resource.id },
    payload: {
      name: step.name.trim(),
      description: draft.resource.description,
      spec: Resource.ResourceSpec.cases.McpServer.make({ ...base, auth: draft.spec.auth, policy: draft.spec.policy }),
      labels: step.labels,
    },
  });
  return updated.id;
});

/** Writes a server's spec with its new auth methods, then the static client secrets typed for its OAuth methods (never read back). */
export const saveAuth = Effect.fn("Servers.saveAuth")(function* (
  resource: Resource.Resource,
  spec: McpSpec,
  clientSecrets: ReadonlyArray<Credential.ClientSecret>,
) {
  const api = yield* HubClient;
  const saved = yield* api.resources.update({
    params: { resourceId: resource.id },
    payload: { name: resource.name, description: resource.description, spec },
  });
  yield* Effect.forEach(
    clientSecrets,
    (payload) => api.servers.setClientSecret({ params: { resourceId: resource.id }, payload }),
    { discard: true },
  );
  return saved;
});
