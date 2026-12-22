# agx

Two products in one repository, released together under one version:

- **agx**, the CLI (`agx`) and daemon (`agxd`) in Go: one configuration of skills, MCP servers and instructions for every coding agent. Go lives at the root (`cmd/`, `internal/`, module `github.com/tarik02-org/agx`); its notes are in [docs/development](docs/development/README.md), its design in [docs/design.md](docs/design.md) and [docs/architecture.md](docs/architecture.md), terms in [GLOSSARY.md](GLOSSARY.md).
- **agx hub**, a self-hosted server giving harnesses one MCP endpoint, in TypeScript under `packages/hub-*`, shipped as the image `ghcr.io/tarik02-org/agx-hub`. Docs, design and terms: [docs/hub](docs/hub/README.md).

## Packages

The pnpm workspace is `packages/*`. A hub package's directory `hub-<name>` is the package `@agx-hub/<name>`.

- `client` (`agx-client`), `opencode` (`agx-opencode`): agx's Effect client for the daemon and its OpenCode plugin. They use the `opencode` catalog: the Effect version OpenCode gives plugins (`pnpm-workspace.yaml`). [docs/development/opencode.md](docs/development/opencode.md).
- `system-prompt` (`agx-system-prompt`): the system prompt edit engine (append, prepend, replace, patch), plain TypeScript with no dependencies, shared by `hub-domain`, `hub-web` and the OpenCode plugin. agx's `internal/sysprompt` applies the same rules; both pass `packages/system-prompt/test/cases.json`. [ADR 0018](docs/adr/0018-system-prompt-edits.md).
- `release` (`agx-release`): the release tool every workflow runs (`node packages/release/src/main.ts --help`). It imports no other package. [docs/development/releasing.md](docs/development/releasing.md).
- The hub, where dependencies point down; a package imports only from packages below it:
  1. `hub-server` — HTTP API handlers, the MCP endpoint, persistence (`Database`, `Encryption`, `BlobStore`) and workers. Node only at `src/main.ts`.
  2. `hub-mcp` — the Effect wrapper over the official MCP SDK: `McpClient` for upstream servers (HTTP through Effect's `HttpClient`), `McpServer` for the endpoint harnesses connect to (stateless streamable HTTP, tools computed per request). No other package imports the SDK.
  3. `hub-domain` — schemas and the `HttpApi` contract shared with the web app. Platform-neutral: no DOM, no node.

  `hub-web` sits beside `hub-server` and imports only `hub-domain`: the TanStack Start SPA. Before changing it, read [packages/hub-web/AGENTS.md](packages/hub-web/AGENTS.md).

## TypeScript rules (the hub and `release`)

Effect 4 differs from v3: read its source (github.com/Effect-TS/effect, `packages/effect/src/**`, `packages/platform/node`, `packages/sql/pg`) before using an API, and do not write from memory.

- Effect first: if Effect has it (`HttpClient`, `FileSystem`, `Path`, `ChildProcess`, `Config`, `Schema`, `effect/crypto`, `effect/sql`, `Clock`, `Random`, `Stream`, `Schedule`), use it. Hand-roll only what Effect lacks, and say why in a comment.
- No `node:` imports and no Node globals (`process`, `Buffer`). The exceptions are the platform seams listed in `vite.config.ts` (`platformSeams`), each with its reason. Third-party SDKs enter through one Effect wrapper module each, via `Effect.tryPromise` with a typed `catch`.
- Async control flow is Effect: no `async`/`await`, `new Promise`, `try`/`catch`, `Date.now`, `Math.random`, `crypto.*`, `JSON.parse`, `console`, `setTimeout`. Lint enforces this as errors: Effect's strict Oxlint preset and the house rules in `vite.config.ts`.
- Module style, service shape, errors:
  - one PascalCase module per concept, re-exported as `export * as X from "./X.ts"`;
  - a service spans three files: `X.ts` holds `class X extends Context.Service<X, {...}>()("@agx-hub/<package>/X") {}` (`agx-release/X` in the release tool) with the schemas, errors and types of its shape, and imports no implementation; `XLive.ts` holds `makeX = Effect.fn("makeX")(…)` and `XLive` (`(options) => Layer` when built from input, one options object); `XTest.ts` holds `XTest`, only where a test needs a double. Dependencies are `yield*`ed, never passed to a factory. Import `XLive`/`XTest`/`makeX` by name (`import { XLive } from "./XLive.ts"`);
  - live layers are composed in `runtime.ts`; the entry point (`main.ts`, `Cli.ts`) supplies the platform layers and configuration;
  - every failure a `Schema.TaggedError`, error channels fully typed, branch with `Effect.catchTags` / `Match`.
- Import Effect and workspace packages by module, from the defining module's subpath: `import * as Effect from "effect/Effect"`, `import * as Resource from "@agx-hub/domain/Resource"`. A package lists each public module in `package.json` `exports`; its `index.ts` is the only barrel and nothing else re-exports. Relative imports use `.ts`.
- Values crossing a boundary (HTTP, MCP, database rows, stored JSON) are decoded through a `Schema`.
- The hub's database is `@effect/sql` (`@effect/sql-pg`, PGlite in tests), not Drizzle, an exception to the Effect guidelines' database rule; Kysely is only Better Auth's dialect (`SqlKysely.ts`). The rule's intent holds: queries live in repository services (`XStore` / `XStoreLive`), the only modules that know table names and run `sql`; they decode rows with `SqlSchema`/`Schema` and fail with `Database.DatabaseError`. Services take transactions through `Transactions`. Lint keeps `effect/sql` to the modules listed in `vite.config.ts` (`databaseModules`).
- Hub migrations (`packages/hub-server/src/migrations`) are appended from `0002`; an applied one is never edited (`Migrations.ts`).

## Everywhere

- Examples, fixtures, tests and docs use generic names: `acme`, `client-x`, `/work/acme`, `example.com`, invented people. Never real people, employers, clients, hosts, private repositories or paths.
- Go: `nix develop -c go test ./...` and the checks in [docs/development](docs/development/README.md#building-and-testing).
- TypeScript: pnpm and vite-plus only. Gate: `pnpm check` (format, lint with Effect's diagnostics and every package's types in one `effect-tsgo vp check`, then tests). Fix findings at their cause; an exception is a commented override in `vite.config.ts` (or an allowed unstable API in `tsconfig.hub.json`), never an inline disable. One hub package's types: `pnpm exec effect-tsgo tsc -b packages/<name>`; never run `effect-tsgo patch`.
- Hub tests: `@effect/vitest` (`it.effect`, `it.layer`), run by `vp test`. Cover behavior that can realistically break; prefer in-memory `XTest` doubles over mocks (module mocking is a lint error).
- Shared versions live in the `pnpm-workspace.yaml` catalogs (`catalogMode: strict`); packages reference `catalog:` or `catalog:opencode`.
- A change users notice gets a changeset: `pnpm changeset --bump patch|minor|major --summary "…"` writes `.changeset/<name>.md`. Pull request titles and commits are conventional and lowercase (`feat: add upstream oauth`).
