import react from "@vitejs/plugin-react";
import { defineConfig } from "vitest/config";

// The built app (dist/) is served by the factory Worker as static assets, same origin as /api.
// In dev, Vite proxies /api (and its chat WebSocket) to `wrangler dev`.
export default defineConfig({
  plugins: [react()],
  server: { proxy: { "/api": { target: "http://localhost:8787", ws: true } } },
  build: { outDir: "dist", emptyOutDir: true },
  test: {
    environment: "jsdom",
    include: ["src/**/*.test.{ts,tsx}"],
    setupFiles: ["src/test/setup.ts"],
  },
});
