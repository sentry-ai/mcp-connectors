import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";

// Tests run against the shared package's source, so nothing has to be built first.
export default defineConfig({
  resolve: {
    alias: { "@sentry-ai/mcp-shared": fileURLToPath(new URL("./packages/shared/src/index.ts", import.meta.url)) },
  },
  test: { include: ["packages/*/src/**/*.test.ts"] },
});
