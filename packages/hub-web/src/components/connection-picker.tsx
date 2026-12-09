/**
 * Which of the user's connections a rule turns an MCP server on with: `default` unless they pick another of theirs.
 * Connections are made on the Connections page (or the server's page) before a rule names them.
 */
import * as Bundle from "@agx-hub/domain/Bundle";
import * as Resource from "@agx-hub/domain/Resource";
import type * as Credential from "@agx-hub/domain/Credential";
import * as Schema from "effect/Schema";
import type { Choice } from "#/components/choice.tsx";

const isConnectionName = Schema.is(Resource.ConnectionName);

/** The connection choices for a server the user connects to themselves; none for other targets. */
export const connectionChoices = (
  target: Bundle.Item | undefined,
  servers: ReadonlyArray<Credential.ServerConnections> | undefined,
): ReadonlyArray<Choice> => {
  if (target === undefined || !Bundle.Item.guards.Resource(target)) {
    return [];
  }
  const server = servers?.find((candidate) => candidate.resourceId === target.resourceId);
  if (server === undefined) {
    return [];
  }
  const others = server.connections.filter((connection) => connection.name !== Resource.defaultConnection);
  return [
    { value: "", label: Resource.defaultConnection, detail: "Your default connection" },
    ...others.map((connection) => ({
      value: connection.name,
      label: connection.name,
      detail: connection.status === "connected" ? "Connected" : "Not signed in yet",
    })),
  ];
};

/** The target with the picked connection; `""` keeps it without one (the default). */
export const withConnection = (target: Bundle.Item, connection: string): Bundle.Item =>
  Bundle.Item.guards.Resource(target) && isConnectionName(connection) && connection !== Resource.defaultConnection
    ? Bundle.Item.cases.Resource.make({ resourceId: target.resourceId, connection })
    : target;
