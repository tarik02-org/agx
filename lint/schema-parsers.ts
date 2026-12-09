// Oxlint has no `no-restricted-syntax`; this plugin carries the Effect guidelines' schemas rule: a decoder,
// encoder or guard is built once, when its module loads or its service or generic helper is made, and called
// where the data arrives.
import { defineRule, eslintCompatPlugin } from "@oxlint/plugins";
import type { ESTree } from "@oxlint/plugins";

type Node = ESTree.Node;
type FunctionNode = ESTree.ArrowFunctionExpression | ESTree.Function;

// Calls that compile a schema into a parser or build a new schema.
const builders: ReadonlyArray<readonly [string, RegExp]> = [
  ["Schema", /^(decode|encode|validate|asserts$|is$|fromJsonString$|instanceOf$)/],
  ["SqlSchema", /^(findAll|findOne|findOneOption|findNonEmpty|single|void)$/],
  ["HttpClientResponse", /^schema/],
  ["HttpServerRequest", /^schema/],
  ["HttpIncomingMessage", /^schema/],
];

const memberName = (node: Node): string | undefined =>
  node.type === "MemberExpression" &&
  !node.computed &&
  node.object.type === "Identifier" &&
  node.property.type === "Identifier"
    ? `${node.object.name}.${node.property.name}`
    : undefined;

const builderName = (node: ESTree.CallExpression): string | undefined => {
  const name = memberName(node.callee);
  if (name === undefined) {
    return undefined;
  }
  const [namespace = "", property = ""] = name.split(".");
  return builders.some(([module, pattern]) => module === namespace && pattern.test(property))
    ? name
    : undefined;
};

const isFunction = (node: Node): node is FunctionNode =>
  node.type === "ArrowFunctionExpression" ||
  node.type === "FunctionExpression" ||
  node.type === "FunctionDeclaration";

/** A function's name: its declaration's, its variable's, or the span name `Effect.fn` gives it. */
const functionName = (fn: FunctionNode): string | undefined => {
  if (fn.type === "FunctionDeclaration" && fn.id !== null) {
    return fn.id.name;
  }
  const parent = fn.parent;
  if (parent.type === "VariableDeclarator" && parent.id.type === "Identifier") {
    return parent.id.name;
  }
  if (parent.type === "CallExpression" && parent.callee.type === "CallExpression") {
    const label = parent.callee.arguments.at(0);
    if (memberName(parent.callee.callee) === "Effect.fn" && label?.type === "Literal") {
      return String(label.value);
    }
  }
  return undefined;
};

/** A service constructor (`makeX`), run once per layer. */
const isConstructor = (fn: FunctionNode) => /^make[A-Z]/.test(functionName(fn) ?? "");

const parameterNames = (fn: FunctionNode): ReadonlySet<string> =>
  new Set(fn.params.flatMap((param) => (param.type === "Identifier" ? [param.name] : [])));

/** Whether the builder is generic: its arguments name a parameter of the function, so it runs once per schema. */
const usesParameter = (
  call: ESTree.CallExpression,
  fn: FunctionNode,
  text: (node: Node) => string,
): boolean => {
  const names = parameterNames(fn);
  return call.arguments.some((argument) =>
    text(argument)
      .split(/[^\w$]+/)
      .some((word) => names.has(word)),
  );
};

/**
 * Whether the parser, alone or as another builder's argument, is kept (a `const`) or returned for later calls,
 * rather than run or handed to a pipeline where it is built (`Schema.encodeEffect(schema)(value)`).
 */
const isKept = (call: ESTree.CallExpression): boolean => {
  let current: ESTree.CallExpression = call;
  while (current.parent.type === "CallExpression" && current.parent.callee !== current) {
    if (builderName(current.parent) === undefined) {
      return false;
    }
    current = current.parent;
  }
  const parent = current.parent;
  return (
    (parent.type === "VariableDeclarator" &&
      parent.parent.type === "VariableDeclaration" &&
      parent.parent.kind === "const") ||
    parent.type === "ReturnStatement" ||
    (parent.type === "ArrowFunctionExpression" && parent.body === current)
  );
};

/**
 * Whether `fn` runs once for what it builds: a service constructor, or a helper generic over the schema that
 * keeps the parser for later calls instead of running it.
 */
const buildsOnce = (call: ESTree.CallExpression, fn: FunctionNode, text: (node: Node) => string) =>
  isConstructor(fn) || (usesParameter(call, fn, text) && isKept(call));

/**
 * Whether the builder runs once: outside any function (when its module loads), or in a function that builds
 * once — a service's make, or a helper generic over the schema.
 */
const isBuiltOnce = (call: ESTree.CallExpression, text: (node: Node) => string): boolean => {
  let current: Node = call.parent;
  while (current.type !== "Program") {
    if (isFunction(current)) {
      return buildsOnce(call, current, text);
    }
    current = current.parent;
  }
  return true;
};

const parserBuiltOnce = defineRule({
  meta: {
    type: "problem",
    docs: { description: "Build schema decoders, encoders and guards once, not per call." },
    messages: {
      perCall:
        "{{name}} builds a parser each time this code runs: hoist it to a module-level constant (decodeX, encodeX, isX), or build it once in the service's make or per schema in a generic helper.",
    },
  },
  createOnce(context) {
    return {
      CallExpression(node) {
        const name = builderName(node);
        if (
          name !== undefined &&
          !isBuiltOnce(node, (child) => context.sourceCode.getText(child))
        ) {
          context.report({ node, messageId: "perCall", data: { name } });
        }
      },
    };
  },
});

export default eslintCompatPlugin({
  meta: { name: "schema-parsers" },
  rules: { "built-once": parserBuiltOnce },
});
