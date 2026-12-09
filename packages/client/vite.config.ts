import { copyFile } from "node:fs/promises";

import { defineConfig } from "vite-plus";

export default defineConfig({
  run: {
    tasks: {
      build: "vp pack",
    },
  },
  pack: {
    entry: {
      index: "src/index.ts",
      AgxClient: "src/AgxClient.ts",
      AgxClientLive: "src/AgxClientLive.ts",
      SessionProviderClient: "src/SessionProviderClient.ts",
      SessionProviderClientLive: "src/SessionProviderClientLive.ts",
      AgxConnection: "src/AgxConnection.ts",
      AgxConnectionLive: "src/AgxConnectionLive.ts",
      schema: "src/schema.ts",
      error: "src/error.ts",
      protocol: "gen/agx/v1/agx_pb.ts",
    },
    format: ["esm"],
    dts: true,
    deps: { neverBundle: [/^effect(?:\/|$)/] },
    onSuccess: async () => {
      await copyFile("../../LICENSE", "dist/LICENSE");
    },
  },
});
