import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";

export default defineConfig({
  resolve: {
    alias: {
      "@ratel-ai/claude-agent-sdk": fileURLToPath(new URL("./src/index.ts", import.meta.url)),
    },
  },
});
