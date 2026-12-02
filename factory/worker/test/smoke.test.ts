import { env } from "cloudflare:workers";
import { expect, test } from "vitest";

test("a LangGraph graph with structured output runs inside the Durable Object", async () => {
  const result = await env.PROJECT_AGENT.getByName("smoke").smoke();
  expect(result).toEqual({ value: "hello from node2" });
});
