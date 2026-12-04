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
        miniflare: {
          bindings: {
            TEST_MIGRATIONS: migrations,
            // Fake, test-only configuration for the router's Access check and webhook parsers.
            ACCESS_TEAM_DOMAIN: "phil-test.cloudflareaccess.com",
            ACCESS_AUD: "test-access-aud",
            GITHUB_APP_SLUG: "phil-test",
            LINEAR_APP_USER_ID: "44444444-4444-4444-8444-444444444444",
            LINEAR_APP_HANDLE: "philtestapp",
            LINEAR_CLIENT_ID: "test-linear-client",
            NOTIFY_DEFAULT_EMAIL: "owner@example.com",
            NOTIFY_FROM: "phil@example.com",
          },
        },
      }),
    ],
  };
});
