/**
 * The audit log (`audit_events`): every call of an upstream tool, and every change through agx hub's own management
 * tools, with who made it, through which client and agent, which server and tool, how it ended and how long it took;
 * never the arguments. Read a page at a time, filtered by any of those (`Audit.Filter`). It outlives the clients and
 * resources it names, so an event keeps the client's name as it was.
 */
import { Audit, Session } from "@agx-hub/domain";
import type { Client, Resource } from "@agx-hub/domain";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import * as SqlSchema from "effect/sql/SqlSchema";
import type * as Statement from "effect/sql/Statement";
import * as Configuration from "./Configuration.ts";
import type * as Database from "./Database.ts";
import type * as UpstreamCredentials from "./UpstreamCredentials.ts";

type Failure = Database.Failure;

/** The client a call came through, by its name then. */
export interface CallClient {
  readonly id: Client.ClientId;
  readonly name: string;
}

/** One call, for the audit log. */
export interface Call {
  readonly organizationId: Session.OrganizationId;
  readonly userId: Session.UserId;
  /** The client it came through; `null` for a change made in the web app. */
  readonly client: CallClient | null;
  /** The upstream server; `null` for agx hub's own management tools. */
  readonly resourceId: Resource.ResourceId | null;
  readonly tool: string;
  /** The agent that made it; unknown for a change made in the web app. */
  readonly agent?: Audit.Agent | undefined;
}

const AuditRow = Schema.Struct({
  id: Schema.String,
  user_id: Schema.String,
  user_name: Schema.String,
  user_email: Schema.String,
  client_id: Schema.NullOr(Schema.String),
  client_name: Schema.NullOr(Schema.String),
  harness: Schema.NullOr(Schema.String),
  harness_definition: Schema.NullOr(Schema.String),
  agent_name: Schema.NullOr(Schema.String),
  agent_version: Schema.NullOr(Schema.String),
  launch: Schema.NullOr(Schema.String),
  resource_id: Schema.NullOr(Schema.String),
  tool: Schema.String,
  outcome: Audit.Outcome,
  duration_ms: Schema.Int,
  created_at: Schema.DateTimeUtcFromDate,
  cursor: Audit.Cursor,
});

/** The calls a member may see: owners and admins the organization's, members their own (`userId`). */
const Visible = Schema.Struct({ organizationId: Session.OrganizationId, userId: Schema.NullOr(Session.UserId) });

const visibleTo = (member: UpstreamCredentials.Member): typeof Visible.Type => ({
  organizationId: member.membership.id,
  userId: Configuration.isManager(member.membership) ? null : member.userId,
});

export class AuditLog extends Context.Service<
  AuditLog,
  {
    /** Appends an event to the audit log. */
    readonly record: (call: Call, outcome: Audit.Outcome, durationMs: number) => Effect.Effect<void, Failure>;
    /**
     * Up to `limit` events passing `filter`, newest first. Owners and admins see the organization's events; members
     * their own.
     */
    readonly list: (
      member: UpstreamCredentials.Member,
      limit: number,
      filter?: Audit.Filter,
    ) => Effect.Effect<ReadonlyArray<Audit.Entry>, Failure>;
    /** The values the events the member may see hold, for the audit log's filters. */
    readonly facets: (member: UpstreamCredentials.Member) => Effect.Effect<Audit.Facets, Failure>;
  }
>()("@agx-hub/server/AuditLog") {}

export const make = Effect.fn("AuditLog.make")(function* () {
  const sql = yield* SqlClient.SqlClient;

  const record = Effect.fn("AuditLog.record")(function* (call: Call, outcome: Audit.Outcome, durationMs: number) {
    const agent = call.agent ?? Audit.unknownAgent;
    yield* sql`
      INSERT INTO audit_events
        (organization_id, user_id, client_id, client_name, harness, harness_definition, agent_name, agent_version,
         launch, resource_id, tool, outcome, duration_ms)
      VALUES (${call.organizationId}, ${call.userId}, ${call.client?.id ?? null}, ${call.client?.name ?? null},
              ${agent.harness}, ${agent.harnessDefinition}, ${agent.name}, ${agent.version}, ${agent.launch},
              ${call.resourceId}, ${call.tool},
              ${outcome}, ${Math.max(0, Math.round(durationMs))})
    `;
  });

  const visible = ({ organizationId, userId }: typeof Visible.Encoded) =>
    userId === null
      ? sql`c.organization_id = ${organizationId}`
      : sql`c.organization_id = ${organizationId} AND c.user_id = ${userId}`;

  /** The conditions of a filter; an empty list of values filters nothing, as one left out does. */
  const filtered = (filter: Audit.Filter) => {
    const any = (column: string, values: ReadonlyArray<string> | undefined) =>
      values === undefined || values.length === 0 ? [] : [sql`${sql.literal(column)} IN ${sql.in(values)}`];
    const servers = filter.server ?? [];
    const resourceIds = servers.filter((server) => server !== Audit.hubServer);
    const cursor = filter.before?.split(".");
    return [
      ...any("c.user_id", filter.user),
      ...any("c.client_id", filter.client),
      ...(servers.length === 0
        ? []
        : [
            sql.or([
              ...any("c.resource_id", resourceIds),
              ...(servers.includes(Audit.hubServer) ? [sql`c.resource_id IS NULL`] : []),
            ]),
          ]),
      ...any("c.tool", filter.tool),
      ...any("coalesce(c.harness_definition, c.harness)", filter.harness),
      ...any("c.outcome", filter.outcome),
      // A cursor is `<microseconds since the epoch>.<id>`: exact, where a JavaScript date would drop the microseconds.
      ...(cursor === undefined
        ? []
        : [
            sql`(c.created_at, c.id) < (timestamptz 'epoch' + ${cursor[0] ?? "0"}::bigint * interval '1 microsecond',
                                        ${cursor[1] ?? "0"}::bigint)`,
          ]),
    ];
  };

  const findAudit = SqlSchema.findAll({
    Request: Schema.Struct({ ...Visible.fields, limit: Schema.Int, filter: Audit.Filter }),
    Result: AuditRow,
    execute: ({ limit, filter, ...scope }) => sql`
      SELECT c.id::text AS id, c.user_id, u.name AS user_name, u.email AS user_email, c.client_id, c.client_name,
             c.harness, c.harness_definition, c.agent_name, c.agent_version, c.launch, c.resource_id, c.tool,
             c.outcome, c.duration_ms, c.created_at,
             (extract(epoch FROM c.created_at) * 1000000)::bigint::text || '.' || c.id::text AS cursor
      FROM audit_events c
      JOIN users u ON u.id = c.user_id
      WHERE ${sql.and([visible(scope), ...filtered(filter)])}
      ORDER BY c.created_at DESC, c.id DESC
      LIMIT ${limit}
    `,
  });

  const list = Effect.fn("AuditLog.list")(function* (
    member: UpstreamCredentials.Member,
    limit: number,
    filter: Audit.Filter = {},
  ) {
    const rows = yield* findAudit({ ...visibleTo(member), limit, filter });
    return rows.map((row): Audit.Entry => ({
      id: row.id,
      user: { id: row.user_id, name: row.user_name, email: row.user_email },
      client: row.client_id === null ? null : { id: row.client_id, name: row.client_name ?? row.client_id },
      agent: {
        harness: row.harness,
        harnessDefinition: row.harness_definition,
        name: row.agent_name,
        version: row.agent_version,
        launch: row.launch,
      },
      resourceId: row.resource_id,
      tool: row.tool,
      outcome: row.outcome,
      durationMs: row.duration_ms,
      createdAt: row.created_at,
      cursor: row.cursor,
    }));
  });

  const facetsOf = <A extends Schema.Top>(
    Result: A,
    select: (scope: typeof Visible.Encoded) => Statement.Statement<object>,
  ) => SqlSchema.findAll({ Request: Visible, Result, execute: select });

  const findUsers = facetsOf(
    Schema.Struct({ id: Schema.String, name: Schema.String, email: Schema.String }),
    (scope) => sql`
      SELECT u.id, u.name, u.email FROM users u
      WHERE u.id IN (SELECT DISTINCT c.user_id FROM audit_events c WHERE ${visible(scope)})
      ORDER BY u.name, u.email
    `,
  );
  // A client renamed or deleted since keeps the name of its last call.
  const findClients = facetsOf(
    Schema.Struct({ id: Schema.String, name: Schema.NullOr(Schema.String) }),
    (scope) => sql`
      SELECT DISTINCT ON (c.client_id) c.client_id AS id, c.client_name AS name
      FROM audit_events c WHERE ${visible(scope)} AND c.client_id IS NOT NULL
      ORDER BY c.client_id, c.created_at DESC
    `,
  );
  const findTools = facetsOf(
    Schema.Struct({ server: Schema.String, tool: Schema.String }),
    (scope) => sql`
      SELECT DISTINCT coalesce(c.resource_id, ${Audit.hubServer}) AS server, c.tool
      FROM audit_events c WHERE ${visible(scope)}
      ORDER BY server, c.tool
    `,
  );
  const findHarnesses = facetsOf(
    Schema.Struct({ name: Schema.String, harness: Schema.NullOr(Schema.String) }),
    (scope) => sql`
      SELECT coalesce(c.harness_definition, c.harness) AS name, max(c.harness) AS harness
      FROM audit_events c WHERE ${visible(scope)} AND coalesce(c.harness_definition, c.harness) IS NOT NULL
      GROUP BY 1
      ORDER BY 1
    `,
  );
  const findOutcomes = facetsOf(
    Schema.Struct({ outcome: Audit.Outcome }),
    (scope) => sql`SELECT DISTINCT c.outcome FROM audit_events c WHERE ${visible(scope)}`,
  );

  const facets = Effect.fn("AuditLog.facets")(function* (member: UpstreamCredentials.Member) {
    const scope = visibleTo(member);
    const tools = yield* findTools(scope);
    const outcomes = new Set((yield* findOutcomes(scope)).map((row) => row.outcome));
    const result: Audit.Facets = {
      users: yield* findUsers(scope),
      clients: (yield* findClients(scope))
        .map((row) => ({ id: row.id, name: row.name ?? row.id }))
        .toSorted((a, b) => a.name.localeCompare(b.name)),
      servers: [...new Set(tools.map((row) => row.server))],
      tools,
      harnesses: yield* findHarnesses(scope),
      // In the order `Outcome` lists them, from fine to worst.
      outcomes: Audit.Outcome.literals.filter((outcome) => outcomes.has(outcome)),
    };
    return result;
  });

  return AuditLog.of({ record, list, facets });
});

export const layer: Layer.Layer<AuditLog, never, SqlClient.SqlClient> = Layer.effect(AuditLog, make());
