import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";

// The tailnet relay's tests live outside the app's test roots: npx vitest run --config scripts/tailnet-relay/vitest.config.ts
export default defineConfig({
  root: fileURLToPath(new URL("../..", import.meta.url)),
  test: {
    include: ["scripts/tailnet-relay/**/*.test.ts"],
    testTimeout: 60_000,
    hookTimeout: 30_000,
  },
});
