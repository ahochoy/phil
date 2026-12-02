import "../src/langgraph-runtime";
import { Annotation, Command, END, START, StateGraph, interrupt } from "@langchain/langgraph";
import { applyD1Migrations, type D1Migration } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { beforeAll, expect, test } from "vitest";
import { D1CheckpointSaver } from "../src/checkpoint/d1-saver";
import { d1Sql } from "../src/db/sql";

const State = Annotation.Root({
  answer: Annotation<string>(),
});

function buildGraph(saver: D1CheckpointSaver) {
  return new StateGraph(State)
    .addNode("ask", () => ({ answer: interrupt("q") as string }))
    .addEdge(START, "ask")
    .addEdge("ask", END)
    .compile({ checkpointer: saver });
}

beforeAll(async () => {
  const { TEST_MIGRATIONS } = env as unknown as { TEST_MIGRATIONS: D1Migration[] };
  await applyD1Migrations(env.DB, TEST_MIGRATIONS);
});

test("an interrupted graph resumes from D1 in a new saver instance", async () => {
  const config = { configurable: { thread_id: "resume-1" } };

  const first = buildGraph(new D1CheckpointSaver(d1Sql(env.DB)));
  await first.invoke({}, config);
  const paused = await first.getState(config);
  expect(paused.next).toEqual(["ask"]);

  // A different saver instance and a freshly compiled graph: only D1 carries the state across.
  const second = buildGraph(new D1CheckpointSaver(d1Sql(env.DB)));
  const result = await second.invoke(new Command({ resume: "a" }), config);
  expect(result.answer).toBe("a");
  expect((await second.getState(config)).values.answer).toBe("a");
});

test("list filters on metadata and deleteThread removes every row, on D1", async () => {
  const saver = new D1CheckpointSaver(d1Sql(env.DB));
  const graph = buildGraph(saver);
  const config = { configurable: { thread_id: "list-1" } };
  await graph.invoke({}, config);
  await graph.invoke(new Command({ resume: "x" }), config);

  const all = [];
  for await (const tuple of saver.list(config)) all.push(tuple);
  expect(all.length).toBeGreaterThan(1);

  const filtered = [];
  for await (const tuple of saver.list(config, { filter: { source: "loop" } })) filtered.push(tuple);
  expect(filtered.length).toBeGreaterThan(0);
  expect(filtered.every((t) => t.metadata?.source === "loop")).toBe(true);

  await saver.deleteThread("list-1");
  expect(await saver.getTuple(config)).toBeUndefined();
  const remaining = await env.DB.prepare("SELECT COUNT(*) AS n FROM writes WHERE thread_id = ?").bind("list-1").first<{ n: number }>();
  expect(remaining?.n).toBe(0);
});
