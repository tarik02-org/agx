import { defineConfig } from "vite-plus";

export default defineConfig({
  test: {
    testTimeout: 30_000,
    // Building a suite's layer starts a PGlite (wasm PostgreSQL) and often an HTTP server and Git repositories, and
    // closing it waits for their connections to drain, under the load of the other workers doing the same.
    hookTimeout: 60_000,
    teardownTimeout: 30_000,
    globalSetup: ["./test/GlobalSetup.ts"],
    // Each worker holds a PGlite of its own per suite; past a handful they only contend for CPU and memory.
    maxWorkers: 6,
    // A project with a worker cap of its own runs as a group of its own, after the other packages' tests.
    sequence: { groupOrder: 1 },
    // The suites' repositories are local (bare ones over `file://`, `git http-backend` over `http://`), and so are
    // their upstream servers and authorization servers.
    env: { AGX_HUB_GIT_PROTOCOLS: "https,http,file", AGX_HUB_ALLOWED_NETWORKS: "127.0.0.0/8" },
  },
});
