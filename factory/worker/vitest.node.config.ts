import { defineConfig } from "vitest/config";

// Plain Node tests (no workerd): LangChain's checkpointer validation suite runs against better-sqlite3.
export default defineConfig({
  test: {
    // The validation suite calls describe/it/beforeAll as globals.
    globals: true,
    include: ["test-node/**/*.test.ts"],
    testTimeout: 60_000,
    hookTimeout: 60_000,
  },
});
