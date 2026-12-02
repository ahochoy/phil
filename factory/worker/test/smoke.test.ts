import { env } from "cloudflare:workers";
import { expect, test } from "vitest";

// The first call cold-starts the Durable Object and loads LangGraph; alongside the other test files
// that took 4-5s, at the edge of the 5s default, so it gets more room.
test("a LangGraph graph with structured output runs inside the Durable Object", { timeout: 30_000 }, async () => {
  const result = await env.PROJECT_AGENT.getByName("smoke").smoke();
  expect(result).toEqual({ value: "hello from node2" });
});
