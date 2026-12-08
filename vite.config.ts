import cloudflare from "@cloudflare/oxlint-config/vite-plus";
import { defineConfig } from "vite-plus";

// agx's own TypeScript: its client and OpenCode plugin, and the module Go embeds.
const agxPackages = ["packages/client/**", "packages/opencode/**", "internal/**"];

// Agent tool folders, from anti-slop's README, and generated code.
const ignorePatterns = [
  ".agent/**",
  ".agents/**",
  ".claude/**",
  ".codex/**",
  ".continue/**",
  ".cursor/**",
  ".gemini/**",
  ".opencode/**",
  ".pi/**",
  ".roo/**",
  ".windsurf/**",
  "**/gen/**",
  "**/dist/**",
  "**/build/**",
  // Written by the TanStack Router plugin on every dev and build run.
  "**/routeTree.gen.ts",
  // Go injects bindings and exports into this embedded module fragment.
  "internal/mcptools/client.mjs",
];

export default defineConfig({
  run: {
    tasks: {
      "check:workspace": {
        command: "effect-tsgo tsc -b && vp check && vp test",
        dependsOn: ["agx-client#build"],
        cache: false,
      },
      "lint:workspace": {
        command: "vp lint",
        dependsOn: ["agx-client#build"],
        cache: false,
      },
    },
  },
  test: {
    // The OpenCode plugin's tests run on `node --test` against a built plugin (`pnpm test`).
    projects: ["packages/hub-*", "packages/release"],
    passWithNoTests: true,
  },
  lint: {
    extends: [cloudflare],
    env: cloudflare.env,
    ignorePatterns: [...cloudflare.ignorePatterns, ...ignorePatterns],
    jsPlugins: [
      { name: "anti-slop", specifier: "@spacemansh/anti-slop" },
      { name: "anti-slop-effect", specifier: "@spacemansh/anti-slop/effect" },
    ],
    options: {
      typeAware: true,
      typeCheck: true,
      denyWarnings: true,
      reportUnusedDisableDirectives: "error",
    },
    rules: {
      // `_tag` is Effect's discriminant convention
      "no-underscore-dangle": ["error", { allow: ["_tag"] }],
      curly: ["error", "all"],
      eqeqeq: ["error", "always"],
      // AGENTS.md mandates `import * as Effect from "effect/Effect"`
      "import-x/no-namespace": "off",
      // `export interface X extends Schema.Schema.Type<typeof X> {}` is Effect's opaque schema type idiom
      "typescript/no-empty-object-type": ["error", { allowInterfaces: "with-single-extends" }],
      // fires on every generic-erasure seam; each cast instead needs a `// SAFETY:` invariant through
      // `anti-slop/require-safety-comment-for-type-assertion`
      "typescript/no-unsafe-type-assertion": "off",
      "import/no-nodejs-modules": "error",
      "anti-slop/no-module-mocking": "error",
      "anti-slop/no-shape-in-symbol-names": "error",
      "anti-slop/no-runtime-typeof": ["error", { allowInTypeGuards: true }],
      "anti-slop/no-unknown-parameters": "error",
      "anti-slop/require-safety-comment-for-type-assertion": "error",
      "anti-slop-effect/no-manual-effect-error-tag": "error",
      "anti-slop-effect/no-manual-tag-comparison": "error",
      "anti-slop-effect/no-manual-tagged-construction": "error",
      "anti-slop-effect/no-service-constructor-imports": "error",
      "anti-slop-effect/prefer-effect-match": "error",
    },
    overrides: [
      {
        // hooks live in `.tsx`; in `.ts` the rule mistakes Effect's `Service.use(...)` for React's `use`
        files: ["**/*.ts"],
        rules: { "react-hooks/rules-of-hooks": "off" },
      },
      {
        // Process entry points and build configuration run on Node directly.
        files: [
          "packages/hub-server/src/main.ts",
          "packages/hub-server/scripts/demo-mcp-server.ts",
          "packages/release/src/main.ts",
          "**/vite*.config.ts",
        ],
        rules: { "import/no-nodejs-modules": "off" },
      },
      {
        files: agxPackages,
        rules: {
          // The hub's house rules that agx's own TypeScript predates: its style (inline type
          // imports, `T[]`), and its Node-hosted plugin and tests.
          "import/consistent-type-specifier-style": "off",
          "typescript/array-type": "off",
          "import/no-nodejs-modules": "off",
          "no-promise-executor-return": "off",
          "unicorn/prefer-string-replace-all": "off",
          // Names and types come from the Protobuf and OpenCode APIs it implements.
          "anti-slop/no-shape-in-symbol-names": "off",
          "anti-slop/no-unknown-parameters": "off",
          "quality/no-conditional-empty-object-spread": "off",
          "quality/no-known-value-widening": "off",
          "quality/no-unknown-returns": "off",
          "quality/no-unsafe-dictionary-type": "off",
          "no-restricted-properties": [
            "error",
            ...[
              "mapError",
              "mapErrorEager",
              "mapBoth",
              "mapBothEager",
              "catch",
              "catchEager",
              "catchCause",
              "catchDefect",
              "orDie",
              "orElseSucceed",
              "ignore",
              "ignoreCause",
              "option",
            ].map((property) => ({
              object: "Effect",
              property,
              message:
                "Handle specific error tags or reasons explicitly with catchTag, catchTags, or catchReason.",
            })),
          ],
        },
      },
      {
        files: ["packages/opencode/test/**"],
        // Process readiness checks must poll sequentially.
        rules: { "no-await-in-loop": "off" },
      },
    ],
  },
  fmt: {
    ignorePatterns: [
      "pnpm-lock.yaml",
      // Published JSON schemas are generated by Go.
      "schema/**",
      // Written by the release tool on the version pull request, in its own style.
      "CHANGELOG.md",
      ...ignorePatterns,
    ],
    sortImports: true,
    sortPackageJson: true,
    overrides: [
      {
        // The hub's and the release tool's code: wider lines, imports in the order written.
        files: ["packages/hub-*/**", "packages/release/**"],
        options: { printWidth: 120, sortImports: false },
      },
    ],
  },
});
