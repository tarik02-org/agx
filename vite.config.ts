import cloudflare from "@cloudflare/oxlint-config/vite-plus";
import { presets as effectPresets, strict as effectStrict } from "@effect/tsgo/oxlint-presets";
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

// Generic lint categories must not opt into Effect diagnostics beyond its strict preset.
const effectRules = {
  ...Object.fromEntries(
    Object.values(effectPresets).flatMap((preset) =>
      Object.keys(preset.rules ?? {}).map((name) => [name, "off"] as const),
    ),
  ),
  ...effectStrict.rules,
};

// AGENTS.md: time, randomness, ids, IO, config, async control flow, errors and JSON go through Effect.
const effectHouseRules = Object.fromEntries(
  [
    "async-function",
    "crypto-random-uuid",
    "crypto-random-uuid-in-effect",
    "deterministic-keys",
    "effect-try-without-catch",
    "extends-native-error",
    "global-console",
    "global-console-in-effect",
    "global-date",
    "global-date-in-effect",
    "global-fetch",
    "global-fetch-in-effect",
    "global-json",
    "global-json-in-effect",
    "global-random",
    "global-random-in-effect",
    "global-timers",
    "global-timers-in-effect",
    "instance-of-schema",
    "new-promise",
    "node-builtin-import",
    "prefer-namespace-import",
    "prefer-schema-tagged-error",
    "process-env",
    "process-env-in-effect",
    "promise-all-in-effect",
    "promise-race-in-effect",
    "schema-sync",
    "service-not-as-class",
  ].map((name) => [`effecttsgo/${name}`, "error"] as const),
);

// Each workspace package and the workspace packages it may import: the hub's dependencies point down
// (AGENTS.md), the release tool imports none, the OpenCode plugin imports agx's client.
const packageImports = {
  client: [],
  "hub-domain": [],
  "hub-mcp": [],
  "hub-server": ["@agx-hub/domain", "@agx-hub/mcp"],
  "hub-web": ["@agx-hub/domain"],
  opencode: ["agx-client"],
  release: [],
} satisfies Record<string, ReadonlyArray<string>>;
const packageNames = {
  client: "agx-client",
  "hub-domain": "@agx-hub/domain",
  "hub-mcp": "@agx-hub/mcp",
  "hub-server": "@agx-hub/server",
  "hub-web": "@agx-hub/web",
  opencode: "agx-opencode",
  release: "agx-release",
} satisfies Record<keyof typeof packageImports, string>;
type PackageDirectory = keyof typeof packageImports;
// SAFETY: the keys of the literal above.
const packageDirectories = Object.keys(packageImports) as ReadonlyArray<PackageDirectory>;

const escapeRegex = (value: string) => value.replaceAll(/[.*+?^${}()|[\]\\/]/g, String.raw`\$&`);

const noNodeImports = {
  group: ["node:*"],
  allowTypeImports: true,
  message:
    "Use an Effect platform service; Node's modules are imported only in the platform seams listed in vite.config.ts.",
};

const noRelativeIntoPackages = {
  regex: String.raw`^\.\.?/(\.\./)*(${packageDirectories.map(escapeRegex).join("|")})/src(/|$)`,
  message: "Import another package by its name.",
};

const noSqlImports = {
  regex: String.raw`^(effect/sql|@effect/sql-[a-z]+)(/|$)`,
  message: "Only the database modules listed in vite.config.ts run SQL; go through their services.",
};

const packageBoundary = (directory: PackageDirectory) => {
  const allowed: ReadonlyArray<string> = packageImports[directory];
  const banned = packageDirectories
    .filter((other) => other !== directory && !allowed.includes(packageNames[other]))
    .map((other) => escapeRegex(packageNames[other]));
  return {
    regex: `^(${banned.join("|")})(/|$)`,
    message: `${packageNames[directory]} imports only ${allowed.join(", ") || "no other workspace package"} (vite.config.ts).`,
  };
};

interface ImportPattern {
  readonly group?: Array<string>;
  readonly regex?: string;
  readonly allowTypeImports?: boolean;
  readonly message: string;
}

// An override replaces the rule's options, so each one repeats the patterns that still apply.
const restrictedImports = (
  directory: PackageDirectory,
  allow: { node?: boolean; sql?: boolean } = {},
): ["error", { patterns: Array<ImportPattern> }] => [
  "error",
  {
    patterns: [
      ...(allow.node ? [] : [noNodeImports]),
      ...(allow.sql ? [] : [noSqlImports]),
      noRelativeIntoPackages,
      packageBoundary(directory),
    ],
  },
];

// Platform seams: Node's own module is the only way here.
const platformSeams = [
  // The process entry point creates the Node listener the HTTP server runs on.
  "packages/hub-server/src/main.ts",
  // A process entry point like `src/main.ts`, for the demo upstream servers.
  "packages/hub-server/scripts/demo-mcp-server.ts",
];

// The modules that own the database: only they import `effect/sql` or a driver and know table names.
const databaseModules = [
  "packages/hub-server/src/Database.ts",
  "packages/hub-server/src/Migrations.ts",
  "packages/hub-server/src/migrations/**",
  // Better Auth's Kysely dialect over the pool.
  "packages/hub-server/src/SqlKysely.ts",
  "packages/hub-server/src/BlobStore.ts",
  "packages/hub-server/src/BundleStore.ts",
  "packages/hub-server/src/CredentialStore.ts",
  "packages/hub-server/src/ResourceStore.ts",
  "packages/hub-server/src/RuleStore.ts",
  "packages/hub-server/src/SkillStore.ts",
  // The upgrade script migrates a database in place.
  "packages/hub-server/scripts/Upgrade.ts",
  // Tests seed and inspect the database the code under test reads.
  "packages/hub-server/test/**",
  // TODO(effect-guidelines phase 4): move these modules' queries into repositories.
  "packages/hub-server/src/AccessGrants.ts",
  "packages/hub-server/src/Approvals.ts",
  "packages/hub-server/src/AuditLog.ts",
  "packages/hub-server/src/Auth.ts",
  "packages/hub-server/src/Cleanup.ts",
  "packages/hub-server/src/Clients.ts",
  "packages/hub-server/src/Configuration.ts",
  "packages/hub-server/src/EventBus.ts",
  "packages/hub-server/src/GitCredentials.ts",
  "packages/hub-server/src/HarnessAuth.ts",
  "packages/hub-server/src/LocalSkills.ts",
  "packages/hub-server/src/ManagementTool.ts",
  "packages/hub-server/src/McpContexts.ts",
  "packages/hub-server/src/McpManagement.ts",
  "packages/hub-server/src/Organizations.ts",
  "packages/hub-server/src/SecretRequests.ts",
  "packages/hub-server/src/SkillSources.ts",
  "packages/hub-server/src/UpstreamConnections.ts",
  "packages/hub-server/src/UpstreamCredentials.ts",
  "packages/hub-server/src/UpstreamSignIn.ts",
];

const timers = [
  "setTimeout",
  "clearTimeout",
  "setInterval",
  "clearInterval",
  "setImmediate",
  "queueMicrotask",
];
const restrictedGlobals = (
  allow: { encodeURIComponent?: boolean } = {},
): ["error", ...Array<{ name: string; message: string }>] => [
  "error",
  ...timers.map((name) => ({
    name,
    message:
      "Use Effect timers (Effect.sleep, Effect.timeout, Schedule) in a fiber that can be interrupted.",
  })),
  ...(allow.encodeURIComponent
    ? []
    : [
        {
          name: "encodeURIComponent",
          message: "Build URLs with UrlPath.make and HttpClientRequest's url parameters.",
        },
      ]),
];

export default defineConfig({
  run: {
    tasks: {
      "check:workspace": {
        command: "effect-tsgo vp check && vp test",
        dependsOn: ["agx-client#build"],
        cache: false,
      },
      // Format, lint, and type-check every package in one pass, with Effect's checker.
      "lint:workspace": {
        command: "effect-tsgo vp check",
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
    extends: [cloudflare, { ...effectStrict, rules: effectRules }],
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
      ...effectHouseRules,
      // `_tag` is Effect's discriminant convention; TanStack Router keeps a history entry's position under
      // `__TSR_index` (hub-web's route-dialog.tsx)
      "no-underscore-dangle": ["error", { allow: ["_tag", "__TSR_index"] }],
      curly: ["error", "all"],
      eqeqeq: ["error", "always"],
      // AGENTS.md mandates `import * as Effect from "effect/Effect"`
      "import-x/no-namespace": "off",
      "import/no-cycle": "error",
      "import/no-duplicates": "error",
      "typescript/no-explicit-any": "error",
      "typescript/no-unnecessary-condition": "error",
      // A `default` does not stand in for a union member nobody handled.
      "typescript/switch-exhaustiveness-check": "error",
      // `export interface X extends Schema.Schema.Type<typeof X> {}` is Effect's opaque schema type idiom
      "typescript/no-empty-object-type": ["error", { allowInterfaces: "with-single-extends" }],
      // fires on every generic-erasure seam; each cast instead needs a `// SAFETY:` invariant through
      // `anti-slop/require-safety-comment-for-type-assertion`
      "typescript/no-unsafe-type-assertion": "off",
      "no-restricted-globals": restrictedGlobals(),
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
      ...packageDirectories.map((directory) => ({
        files: [`packages/${directory}/**`],
        rules: { "no-restricted-imports": restrictedImports(directory) },
      })),
      {
        files: databaseModules,
        rules: { "no-restricted-imports": restrictedImports("hub-server", { sql: true }) },
      },
      {
        files: platformSeams,
        rules: {
          "no-restricted-imports": restrictedImports("hub-server", { node: true }),
          "effecttsgo/node-builtin-import": "off",
        },
      },
      {
        // Build configuration runs on Node directly.
        files: ["**/vite*.config.ts"],
        rules: { "no-restricted-imports": "off", "effecttsgo/node-builtin-import": "off" },
      },
      {
        // Scripts start through NodeRuntime.runMain, never a hand-run promise.
        files: ["packages/*/scripts/**"],
        rules: {
          "no-restricted-properties": [
            "error",
            ...["runPromise", "runPromiseExit", "runSync", "runSyncExit"].map((property) => ({
              object: "Effect",
              property,
              message: "Compose Effects and start process entry points with NodeRuntime.runMain.",
            })),
          ],
        },
      },
      {
        // Tests send headers and cookies encoded the way harnesses and browsers encode them.
        files: ["packages/*/test/**"],
        rules: { "no-restricted-globals": restrictedGlobals({ encodeURIComponent: true }) },
      },
      {
        // The audit filter spread into its query is a plain decoded struct, not a class instance.
        files: ["packages/hub-web/src/api/Api.ts"],
        rules: { "typescript/no-misused-spread": "off" },
      },
      {
        // The editor view is made once per mount (the parent keys the editor by file); later props reach it
        // through the effects after it.
        files: ["packages/hub-web/src/components/code-editor.tsx"],
        rules: { "react-hooks/exhaustive-deps": "off" },
      },
      {
        // HTML requires the exact charset label `utf-8`; the rule targets JS encoding APIs.
        files: ["packages/hub-web/src/routes/__root.tsx"],
        rules: { "unicorn/text-encoding-identifier-case": "off" },
      },
      {
        // An in-memory lookup key, not a URL: escaping its parts keeps `/` an unambiguous separator.
        files: ["packages/hub-server/src/EventBus.ts"],
        rules: { "no-restricted-globals": restrictedGlobals({ encodeURIComponent: true }) },
      },
      {
        // TODO(effect-guidelines phase 5): build these URLs with UrlPath.make.
        files: [
          "packages/hub-mcp/src/McpOAuth.ts",
          "packages/hub-mcp/src/McpSkills.ts",
          "packages/hub-server/src/SecretRequests.ts",
          "packages/hub-server/src/UpstreamServing.ts",
          "packages/hub-web/src/components/skill-diff.tsx",
          "packages/release/src/GitHub.ts",
        ],
        rules: { "no-restricted-globals": restrictedGlobals({ encodeURIComponent: true }) },
      },
      {
        files: agxPackages,
        rules: {
          // The hub's house rules that agx's own TypeScript predates: its style (inline type
          // imports, `T[]`), and its Node-hosted plugin and tests.
          "import/consistent-type-specifier-style": "off",
          "typescript/array-type": "off",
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
        // agx's client and OpenCode plugin follow the hub's module layout and import rules, not its Effect
        // diagnostics: they run on the Effect OpenCode gives plugins (the `opencode` catalog).
        files: agxPackages,
        rules: {
          ...Object.fromEntries(
            Object.keys({ ...effectRules, ...effectHouseRules }).map(
              (name) => [name, "off"] as const,
            ),
          ),
          "effecttsgo/prefer-namespace-import": "error",
        },
      },
      {
        // TODO(effect-guidelines phase 2): import `effect/crypto` modules by namespace.
        files: [
          "packages/opencode/src/SkillDeployer.ts",
          "packages/opencode/src/lease.ts",
          "packages/opencode/src/runtime.ts",
          "packages/opencode/src/sessions.ts",
        ],
        rules: { "effecttsgo/prefer-namespace-import": "off" },
      },
      {
        // TODO(effect-guidelines phase 2): import `@agx-hub/domain` modules by namespace, once.
        files: ["packages/hub-server/test/McpManagement.test.ts"],
        rules: { "import/no-duplicates": "off" },
      },
      {
        // Tests are read-only during the effect-guidelines refactor: the fixture server's switch leaves
        // notifications without a method out. Flagged for the owner.
        files: ["packages/hub-server/test/UpstreamLists.test.ts"],
        rules: { "typescript/switch-exhaustiveness-check": "off" },
      },
      {
        // The OpenCode plugin's end-to-end test drives OpenCode and agx's daemon as Node processes.
        files: ["packages/opencode/test/**"],
        rules: {
          "no-restricted-imports": restrictedImports("opencode", { node: true }),
          "effecttsgo/node-builtin-import": "off",
          // Process readiness checks must poll sequentially.
          "no-await-in-loop": "off",
        },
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
