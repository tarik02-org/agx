/**
 * What every management tool shares: the connection it serves (`Context`, built per caller by `McpManagement`), and
 * how a tool answers and fails.
 */
import type * as Selection from "@agx-hub/domain/Selection";
import type * as Session from "@agx-hub/domain/Session";
import type * as Skill from "@agx-hub/domain/Skill";
import type * as Audit from "@agx-hub/domain/Audit";
import * as McpError from "@agx-hub/mcp/McpError";
import * as McpServer from "@agx-hub/mcp/McpServer";
import type * as McpSchema from "@agx-hub/mcp/McpSchema";
import * as Effect from "effect/Effect";
import type * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as Schema from "effect/Schema";
import type * as Configuration from "./Configuration.ts";
import type * as Database from "./Database.ts";
import type * as HarnessAuth from "./HarnessAuth.ts";
import type * as LocalSkills from "./LocalSkills.ts";
import type * as Clients from "./Clients.ts";
import type * as Organizations from "./Organizations.ts";
import type * as SecretRequests from "./SecretRequests.ts";
import type * as SkillSources from "./SkillSources.ts";
import type * as Transactions from "./Transactions.ts";
import type * as UpstreamCredentials from "./UpstreamCredentials.ts";
import type * as UpstreamProbe from "./UpstreamProbe.ts";
import type * as MemberAccess from "./MemberAccess.ts";
import * as Unexpected from "./Unexpected.ts";

/** The connection a management tool serves: the services it changes configuration through, as the caller. */
export interface Context {
  readonly transactions: Transactions.Transactions["Service"];
  readonly configuration: Configuration.Configuration["Service"];
  readonly credentials: UpstreamCredentials.UpstreamCredentials["Service"];
  readonly probe: UpstreamProbe.UpstreamProbe["Service"];
  readonly sources: SkillSources.SkillSources["Service"];
  readonly local: LocalSkills.LocalSkills["Service"];
  readonly clients: Clients.Clients["Service"];
  readonly secretRequests: SecretRequests.SecretRequests["Service"];
  readonly organizations: Organizations.Organizations["Service"];

  readonly principal: HarnessAuth.Principal;
  readonly member: MemberAccess.Member;
  readonly organizationId: Session.OrganizationId;
  readonly author: Skill.VersionAuthor;
  readonly viewer: SkillSources.Viewer;
  /** The selection the connection was served with this request. */
  readonly selection: Selection.Selection;
  /** Whether the resource is on for this connection. */
  readonly onHere: (resourceId: string) => boolean;

  /** The organization's configuration revision, which `hub_apply` checks `expected_revision` against. */
  readonly revision: Effect.Effect<number, Database.DatabaseError>;
  /**
   * The revision, locked until the surrounding transaction ends, so a batch applies to the configuration it was
   * checked against.
   */
  readonly lockRevision: Effect.Effect<number, Database.DatabaseError>;
  /**
   * Tells every connection of the organization to list again, once a batch has committed. The services announce each
   * change themselves, but an in-process bus hears those before the transaction commits.
   */
  readonly announce: Effect.Effect<void>;
  /**
   * Runs a changing tool's handler with an audit record of how it ended: `ok`, `error`, or what its approval step
   * recorded itself. An answer that waits for the user's input is no end yet.
   */
  readonly audited: <R>(
    tool: string,
    run: (
      finish: (outcome: Audit.Outcome) => Effect.Effect<void>,
    ) => Effect.Effect<McpServer.ToolAnswer, McpError.McpToolError, R>,
  ) => Effect.Effect<McpServer.ToolAnswer, McpError.McpToolError, R>;
  /**
   * Asks the user before a destructive change, as an `ask` tool does; `Some` is either the elicitation to answer with
   * or a detached `pending_approval` result.
   */
  readonly approve: (
    tool: string,
    args: McpSchema.ToolArguments,
    call: McpServer.ToolCall,
    what: ReadonlyArray<string>,
    finish: (outcome: Audit.Outcome) => Effect.Effect<void>,
  ) => Effect.Effect<Option.Option<McpServer.ToolAnswer>, McpError.McpToolError | Unexpected.Unexpected>;
  /**
   * Runs a management tool's post-approval work: inline normally, or immediately detached into a `running` background
   * call when invoked via `hub_call_start`.
   */
  readonly execute: (
    tool: string,
    run: Effect.Effect<McpServer.ToolAnswer, McpError.McpToolError>,
  ) => Effect.Effect<McpServer.ToolAnswer, McpError.McpToolError | Unexpected.Unexpected>;
}

const jsonAnswer = McpServer.jsonResult(Schema.Json);

export const answer = (value: Schema.JsonObject): Effect.Effect<McpSchema.CallToolResult> =>
  jsonAnswer(value).pipe(Unexpected.orDie);

/**
 * A failure of the services the tools call: every one is tagged (domain errors, `Unexpected` ones, `McpToolError`)
 * and has a message, possibly empty.
 */
export interface Failure {
  readonly _tag: string;
  readonly message: string;
}

/** What went wrong, in a sentence a model can act on: the error's message, else its tag and fields. */
const describe = (error: Failure): string => {
  if (Predicate.isTagged(error, "ResourceNotFound") && Predicate.hasProperty(error, "resourceId")) {
    return `There is no resource ${String(error.resourceId)} you can see`;
  }
  if (error.message !== "") {
    return error.message;
  }
  const fields = Object.entries(error)
    .filter(([key]) => key !== "_tag" && key !== "stack" && key !== "message")
    .map(([key, value]) => `${key}: ${Array.isArray(value) ? value.join(", ") : String(value)}`);
  return fields.length === 0 ? error._tag : `${error._tag} (${fields.join("; ")})`;
};

const isToolError = Schema.is(McpError.McpToolError);

/**
 * The tool edge's policy: answers a tool's domain failures as tool errors, with `prefix` before the description;
 * `Unexpected` failures become defects, as in the HTTP handlers.
 */
export const asToolError =
  (tool: string, prefix = "") =>
  <A, E extends Failure, R>(effect: Effect.Effect<A, E, R>): Effect.Effect<A, McpError.McpToolError, R> =>
    Effect.catch(Unexpected.orDie(effect), (error) =>
      isToolError(error)
        ? Effect.fail(prefix === "" ? error : McpError.toolError(tool, `${prefix}${toolErrorText(error)}`))
        : Effect.fail(McpError.toolError(tool, `${prefix}${describe(error)}`)),
    );

const toolErrorText = (error: McpError.McpToolError): string =>
  error.content
    .flatMap((block) => (block.type === "text" && Predicate.isString(block["text"]) ? [block["text"]] : []))
    .join(" ");
