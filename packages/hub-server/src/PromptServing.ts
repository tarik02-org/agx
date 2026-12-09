/**
 * agx hub's own prompt resources of a selection, served as MCP prompts: named by resource ID, filled in by
 * replacing each `{{argument}}` of the template with the argument's value.
 */
import * as Resource from "@agx-hub/domain/Resource";
import type * as Selection from "@agx-hub/domain/Selection";
import * as McpError from "@agx-hub/mcp/McpError";
import * as McpSchema from "@agx-hub/mcp/McpSchema";
import type * as McpServer from "@agx-hub/mcp/McpServer";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

interface PromptEntry {
  readonly resource: Resource.Resource;
  readonly spec: typeof Resource.ResourceSpec.cases.Prompt.Type;
}

/** The prompt resources of a selection, in selection order. */
const promptsIn = (selection: Selection.Selection): ReadonlyArray<PromptEntry> =>
  selection.selected.flatMap((entry) =>
    Resource.ResourceSpec.guards.Prompt(entry.resource.spec)
      ? [{ resource: entry.resource, spec: entry.resource.spec }]
      : [],
  );

const placeholder = /\{\{\s*([A-Za-z0-9_.-]+)\s*\}\}/g;

/**
 * The template with every `{{name}}` of a declared argument replaced by its value, in one pass (a value that itself
 * contains `{{...}}` stays as it is). An optional argument without a value becomes empty; a placeholder that names no
 * declared argument is left in place. Fails when a required argument has no value.
 */
export const fill = (
  name: string,
  spec: typeof Resource.ResourceSpec.cases.Prompt.Type,
  args: Readonly<Record<string, string>>,
): Effect.Effect<string, McpError.McpRequestError> => {
  const missing = spec.arguments.filter((argument) => argument.required && args[argument.name] === undefined);
  if (missing.length > 0) {
    return Effect.fail(
      McpError.invalidParams(`Prompt ${name} needs ${missing.map((argument) => argument.name).join(", ")}`),
    );
  }
  const declared = new Set(spec.arguments.map((argument) => argument.name));
  return Effect.succeed(
    spec.template.replaceAll(placeholder, (whole, argument: string) =>
      declared.has(argument) ? (args[argument] ?? "") : whole,
    ),
  );
};

/** The selection's prompts as one prompt source of an MCP request. */
export const promptsOf = (selection: Selection.Selection): McpServer.Prompts<never> => {
  const entries = promptsIn(selection);
  return {
    list: Effect.succeed(
      entries.map(({ resource, spec }): McpSchema.Prompt => ({
        name: resource.id,
        title: resource.name,
        description: resource.description,
        arguments: spec.arguments.map((argument) => ({
          name: argument.name,
          description: argument.description,
          required: argument.required,
        })),
      })),
    ),
    get: (name, args) => {
      const entry = entries.find((candidate) => candidate.resource.id === name);
      if (entry === undefined) {
        return Effect.succeedNone;
      }
      return fill(name, entry.spec, args).pipe(
        Effect.map((text) =>
          Option.some({
            description: entry.resource.description,
            messages: [{ role: "user" as const, content: McpSchema.text(text) }],
          }),
        ),
      );
    },
  };
};
