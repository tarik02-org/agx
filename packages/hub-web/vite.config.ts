import tailwindcss from "@tailwindcss/vite";
import { tanstackStart } from "@tanstack/react-start/plugin/vite";
import viteReact from "@vitejs/plugin-react";
import { defineConfig, lazyPlugins, loadEnv } from "vite-plus";

// The paths the server answers; everything else is the app. Same-origin in production, proxied in dev.
const serverPaths = ["/api", "/mcp", "/oauth", "/.well-known"];

export default defineConfig(({ mode }) => {
  // `loadEnv` only reads the variable here, in the dev server; `envPrefix` stays `VITE_`, so it never reaches the bundle.
  const target = loadEnv(mode, import.meta.dirname, "AGX_HUB_")["AGX_HUB_DEV_PROXY_TARGET"] ?? "http://127.0.0.1:4380";
  return {
    // Tests run plain modules: the app's build plugins would only generate routes and bundle CSS.
    plugins:
      mode === "test"
        ? []
        : lazyPlugins(() => [
            tailwindcss(),
            tanstackStart({
              // SPA mode: one prerendered shell, served for every path the server does not answer.
              spa: { enabled: true, prerender: { outputPath: "/index.html" } },
            }),
            viteReact(),
          ]),
    build: {
      // The chunks over Vite's 500 kB default are Shiki grammars (`cpp`, `emacs-lisp`, …) that `@pierre/diffs` loads
      // only when a diff shows that language; the app's own chunks stay under this limit.
      chunkSizeWarningLimit: 900,
    },
    // The build prerenders the SPA shell through a preview server it then fetches from at the address it reports.
    // `localhost` may bind `::1` while that address says `127.0.0.1` (BuildKit's containers), so bind the one it says.
    preview: { host: "127.0.0.1" },
    server: {
      proxy: Object.fromEntries(serverPaths.map((path) => [path, { target, changeOrigin: false }])),
    },
    test: {
      include: ["test/**/*.test.ts"],
    },
  };
});
