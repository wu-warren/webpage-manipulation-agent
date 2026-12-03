import { defineConfig } from "vitest/config";
import path from "node:path";
export default defineConfig({
  resolve: { alias: { "@": path.resolve(import.meta.dirname) } },
  test: { include: ["tests/browser/**/*.test.ts"], environment: "node", testTimeout: 60000, hookTimeout: 60000, fileParallelism: false },
});
