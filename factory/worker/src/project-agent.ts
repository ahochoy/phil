import "./langgraph-runtime";
import { Annotation, END, MemorySaver, START, StateGraph } from "@langchain/langgraph";
import { DurableObject } from "cloudflare:workers";
import { z } from "zod";
import type { Env } from "./env";

const SmokeOutput = z.object({ value: z.string() });

const SmokeState = Annotation.Root({
  raw: Annotation<string>(),
  value: Annotation<string>(),
});

export class ProjectAgent extends DurableObject<Env> {
  // Smoke test only: proves LangGraph.js and zod run in a Durable Object. Removed in Task 9.
  async smoke(): Promise<{ value: string }> {
    const graph = new StateGraph(SmokeState)
      .addNode("node1", () => ({ raw: '{"value":"hello from node2"}' }))
      .addNode("node2", (state) => ({ value: SmokeOutput.parse(JSON.parse(state.raw)).value }))
      .addEdge(START, "node1")
      .addEdge("node1", "node2")
      .addEdge("node2", END)
      .compile({ checkpointer: new MemorySaver() });

    const result = await graph.invoke({}, { configurable: { thread_id: "smoke" } });
    return { value: result.value };
  }
}
