import { applyD1Migrations, runInDurableObject, type D1Migration } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { beforeAll, describe, expect, test } from "vitest";
import { createProject, createRun, listModelCalls, updateRun, upsertItem } from "../../src/db/repo";
import { d1Sql } from "../../src/db/sql";
import type { Env } from "../../src/env";
import type { AgentCallUsage, OutboundCtx } from "../../src/run/outbound";
import type { RunAgent, RunOutboundState } from "../../src/run/run-agent";
import { type RunAgentPort, outboundContextFor, serveSandboxRequest } from "../../src/run/sandbox-outbound";

const db = d1Sql(env.DB);

beforeAll(async () => {
  const { TEST_MIGRATIONS } = env as unknown as { TEST_MIGRATIONS: D1Migration[] };
  await applyD1Migrations(env.DB, TEST_MIGRATIONS);
});

const STATE: RunOutboundState = {
  repo: "acme/widgets",
  registries: ["registry.npmjs.org"],
  roundToken: "round-1",
  pushBranch: "phil/item-1",
  pushSha: "c".repeat(40),
  budgetLeftUsd: 4,
};

function stubAgent(overrides: Partial<RunAgentPort> = {}) {
  const calls = { outboundContext: 0, budgetLeftUsd: 0, recorded: [] as AgentCallUsage[] };
  let budget = 4;
  const agent: RunAgentPort & { setBudget(n: number): void } = {
    async outboundContext() {
      calls.outboundContext++;
      return { ...STATE, budgetLeftUsd: budget };
    },
    async budgetLeftUsd() {
      calls.budgetLeftUsd++;
      return budget;
    },
    async recordAgentCall(u) {
      calls.recorded.push(u);
    },
    setBudget(n) {
      budget = n;
    },
    ...overrides,
  };
  return { agent, calls };
}

const USAGE: AgentCallUsage = { model: "m", inputTokens: 10, outputTokens: 5, cacheReadTokens: 0, cacheWriteTokens: 0, costUsd: 0.01 };

describe("SandboxOutbound context", () => {
  test("builds the outbound context from the run agent, reading the budget fresh on every call", async () => {
    const { agent, calls } = stubAgent();
    const waited: Promise<unknown>[] = [];
    const ctx = await outboundContextFor("run-1", agent, (p) => waited.push(p));

    expect(ctx).toMatchObject({ runId: "run-1", repo: "acme/widgets", registries: ["registry.npmjs.org"], roundToken: "round-1", pushBranch: "phil/item-1", pushSha: "c".repeat(40) });
    expect(await ctx.budgetLeftUsd()).toBe(4);
    agent.setBudget(1.5);
    expect(await ctx.budgetLeftUsd()).toBe(1.5);
    expect(calls.budgetLeftUsd).toBe(2);

    await ctx.recordAgentCall(USAGE);
    expect(calls.recorded).toEqual([USAGE]);
    const p = Promise.resolve();
    ctx.waitUntil(p);
    expect(waited).toEqual([p]);
  });

  test("a refused host still gets handleOutbound's answer", async () => {
    const { agent } = stubAgent();
    const response = await serveSandboxRequest(new Request("https://evil.example/x"), {} as Env, () => outboundContextFor("run-1", agent, () => {}));
    expect(response.status).toBe(403);
  });

  test("a failure building the context is a plain 502 with no details", async () => {
    const { agent } = stubAgent({ outboundContext: async () => Promise.reject(new Error("db down: secret sk-or-123")) });
    const response = await serveSandboxRequest(new Request("https://github.com/acme/widgets/info/refs"), {} as Env, () =>
      outboundContextFor("run-1", agent, () => {}),
    );
    expect(response.status).toBe(502);
    const body = await response.text();
    expect(body).toBe("outbound unavailable\n");
  });

  test("a failure inside handleOutbound is a plain 502 with no details", async () => {
    const ctx = { runId: "run-1" } as OutboundCtx;
    const response = await serveSandboxRequest(
      new Request("https://openrouter.ai/api/v1/messages", { method: "POST" }),
      {} as Env,
      async () => ctx,
      async () => {
        throw new Error("token ghs_secret leaked");
      },
    );
    expect(response.status).toBe(502);
    expect(await response.text()).toBe("outbound unavailable\n");
  });
});

describe("RunAgent outbound state", () => {
  test("reads the run's repo, registries, round token, push branch and budget, and records agent calls", async () => {
    const project = await createProject(db, {
      name: "Widgets",
      sourceKind: "github",
      sourceRef: "acme/widgets-outbound",
      repo: "acme/widgets",
      status: "active",
      specMd: "",
      contextMd: "",
      policyMd: "",
      settings: { registries: ["npm", "pypi"] },
    });
    const { item } = await upsertItem(db, project.id, {
      kind: "github",
      externalId: "1",
      externalKey: "#1",
      externalUrl: "https://github.com/acme/widgets/issues/1",
      title: "One",
    });
    const run = await createRun(db, item, { attempt: 1, budgetUsd: 5, branch: "phil/one" });

    const stub = env.RUN_AGENT.getByName(run.id);
    // start() schedules the run's first step at hooks.now(); a year ahead, it never fires in this test.
    await runInDurableObject(stub, (agent: RunAgent) => {
      agent.hooks = { now: () => Date.now() + 365 * 24 * 3600_000 };
    });
    await stub.start(run.id);
    await runInDurableObject(stub, async (agent: RunAgent, state) => {
      expect(await agent.outboundContext()).toEqual({
        repo: "acme/widgets",
        registries: ["registry.npmjs.org", "pypi.org", "files.pythonhosted.org"],
        roundToken: null,
        pushBranch: null,
        pushSha: null,
        budgetLeftUsd: 5,
      });
      state.storage.kv.put("roundToken", "round-xyz");
      state.storage.kv.put("pushBranch", "phil/one");
      state.storage.kv.put("pushSha", "c".repeat(40));
      await agent.recordAgentCall({ ...USAGE, costUsd: 1.25 });
      expect(await agent.outboundContext()).toMatchObject({ roundToken: "round-xyz", pushBranch: "phil/one", pushSha: "c".repeat(40), budgetLeftUsd: 3.75 });
      expect(await agent.budgetLeftUsd()).toBe(3.75);

      // Stopped in the database (the project couldn't reach the agent): no grant is honoured from
      // here, even with the agent's own storage still holding them.
      await updateRun(db, run.id, { status: "stopped", outcome: "Ticket closed" });
      expect(await agent.outboundContext()).toMatchObject({ roundToken: null, pushBranch: null, pushSha: null });
    });

    const calls = await listModelCalls(db, item.id);
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({ step: "build", model: "m", costUsd: 1.25 });
  });

  test("an agent with no run refuses to build a context", async () => {
    const stub = env.RUN_AGENT.getByName("no-such-run");
    await runInDurableObject(stub, async (agent: RunAgent) => {
      await expect(agent.outboundContext()).rejects.toThrow();
    });
  });
});
