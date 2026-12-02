import { cloudflareTest, readD1Migrations } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";

export default defineConfig(async () => {
  // Read in Node, applied to the local D1 inside the tests (applyD1Migrations from "cloudflare:test").
  const migrations = await readD1Migrations("./migrations");
  return {
    // test-node/ holds the plain-Node tests (vitest.node.config.ts); they must not run inside workerd.
    test: { include: ["test/**/*.test.ts"] },
    plugins: [
      cloudflareTest({
        wrangler: { configPath: "./wrangler.jsonc" },
        miniflare: { bindings: { TEST_MIGRATIONS: migrations } },
      }),
    ],
  };
});
