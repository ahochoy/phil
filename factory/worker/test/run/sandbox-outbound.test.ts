import { applyD1Migrations, runInDurableObject, type D1Migration } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { beforeAll, describe, expect, test } from "vitest";
import { createProject, createRun, listModelCalls, updateRun, upsertItem } from "../../src/db/repo";
import { d1Sql } from "../../src/db/sql";
import type { Env } from "../../src/env";
import { FALLBACK_PRICE } from "../../src/model/prices";
import type { AgentCallUsage, OutboundCtx } from "../../src/run/outbound";
import type { RunAgent, RunOutboundState } from "../../src/run/run-agent";
import { type RunAgentPort, outboundContextFor, serveSandboxRequest } from "../../src/run/sandbox-outbound";
import { WEEK_REFUSAL, fakeLedger } from "../support/fake-ledger";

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
  pushFrom: "d".repeat(40),
  buildModel: "test/pi-model",
  budgetLeftUsd: 4,
};

function stubAgent(overrides: Partial<RunAgentPort> = {}) {
  const calls = { outboundContext: 0, reserved: [] as number[], released: [] as string[], recorded: [] as [AgentCallUsage, string][] };
  const agent: RunAgentPort = {
    async outboundContext() {
      calls.outboundContext++;
      return STATE;
    },
    async reserveModelCall(usd) {
      calls.reserved.push(usd);
      return { ok: true, id: "res-1" };
    },
    async releaseModelCall(id) {
      calls.released.push(id);
    },
    async recordAgentCall(u, reservation) {
      calls.recorded.push([u, reservation]);
    },
    ...overrides,
  };
  return { agent, calls };
}

const USAGE: AgentCallUsage = { model: "m", inputTokens: 10, outputTokens: 5, cacheReadTokens: 0, cacheWriteTokens: 0, costUsd: 0.01 };

describe("SandboxOutbound context", () => {
  test("builds the outbound context from the run agent, reserving and settling model calls through it", async () => {
    const { agent, calls } = stubAgent();
    const waited: Promise<unknown>[] = [];
    const price = { in: 1e-6, out: 2e-6, cacheRead: 1e-7, cacheWrite: 1e-6 };
    const priced: string[] = [];
    const ctx = await outboundContextFor("run-1", agent, (p) => waited.push(p), async (model) => {
      priced.push(model);
      return price;
    });
    expect(await ctx.priceOf("test/pi-model")).toEqual(price);
    expect(priced).toEqual(["test/pi-model"]);

    expect(ctx).toMatchObject({
      runId: "run-1",
      repo: "acme/widgets",
      registries: ["registry.npmjs.org"],
      roundToken: "round-1",
      pushBranch: "phil/item-1",
      pushSha: "c".repeat(40),
      pushFrom: "d".repeat(40),
      buildModel: "test/pi-model",
    });
    expect(await ctx.reserveModelCall(0.32)).toEqual({ ok: true, id: "res-1" });
    expect(calls.reserved).toEqual([0.32]);
    await ctx.releaseModelCall("res-1");
    expect(calls.released).toEqual(["res-1"]);

    await ctx.recordAgentCall(USAGE, "res-2");
    expect(calls.recorded).toEqual([[USAGE, "res-2"]]);
    const p = Promise.resolve();
    ctx.waitUntil(p);
    expect(waited).toEqual([p]);
  });

  test("a refused host still gets handleOutbound's answer", async () => {
    const { agent } = stubAgent();
    const response = await serveSandboxRequest(new Request("https://evil.example/x"), {} as Env, () => outboundContextFor("run-1", agent, () => {}, async () => FALLBACK_PRICE));
    expect(response.status).toBe(403);
  });

  test("a failure building the context is a plain 502 with no details", async () => {
    const { agent } = stubAgent({ outboundContext: async () => Promise.reject(new Error("db down: secret sk-or-123")) });
    const response = await serveSandboxRequest(new Request("https://github.com/acme/widgets/info/refs"), {} as Env, () =>
      outboundContextFor("run-1", agent, () => {}, async () => FALLBACK_PRICE),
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
        pushFrom: null,
        buildModel: "anthropic/claude-sonnet-5.5",
        budgetLeftUsd: 5,
      });
      state.storage.kv.put("roundToken", "round-xyz");
      state.storage.kv.put("pushBranch", "phil/one");
      state.storage.kv.put("pushSha", "c".repeat(40));
      state.storage.kv.put("pushFrom", "d".repeat(40));
      await agent.recordAgentCall({ ...USAGE, costUsd: 1.25 }, "none");
      expect(await agent.outboundContext()).toMatchObject({
        roundToken: "round-xyz",
        pushBranch: "phil/one",
        pushSha: "c".repeat(40),
        pushFrom: "d".repeat(40),
        budgetLeftUsd: 3.75,
      });
      expect(await agent.budgetLeftUsd()).toBe(3.75);

      // The round's model is the one Pi was launched with: a settings change mid-round doesn't refuse
      // the rest of the round's calls.
      state.storage.kv.put("roundModel", "anthropic/claude-haiku-4.5");
      expect(await agent.outboundContext()).toMatchObject({ buildModel: "anthropic/claude-haiku-4.5" });
      state.storage.kv.delete("roundModel");

      // Stopped in the database (the project couldn't reach the agent): no grant is honoured from
      // here, even with the agent's own storage still holding them.
      await updateRun(db, run.id, { status: "stopped", outcome: "Ticket closed" });
      expect(await agent.outboundContext()).toMatchObject({ roundToken: null, pushBranch: null, pushSha: null, pushFrom: null });
    });

    const calls = await listModelCalls(db, item.id);
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({ step: "build", model: "m", costUsd: 1.25 });
  });

  // A started run agent with `budgetUsd`, its clock at `clock.t`, holding money with a fake Ledger.
  async function startedAgent(budgetUsd: number) {
    const project = await createProject(db, {
      name: "Widgets",
      sourceKind: "github",
      sourceRef: `acme/${crypto.randomUUID()}`,
      repo: "acme/widgets",
      status: "active",
      specMd: "",
      contextMd: "",
      policyMd: "",
      settings: {},
    });
    const { item } = await upsertItem(db, project.id, {
      kind: "github",
      externalId: "1",
      externalKey: "#1",
      externalUrl: "https://github.com/acme/widgets/issues/1",
      title: "One",
    });
    const run = await createRun(db, item, { attempt: 1, budgetUsd, branch: "phil/one" });
    const stub = env.RUN_AGENT.getByName(run.id);
    const clock = { t: Date.now() + 365 * 24 * 3600_000 };
    const ledger = fakeLedger();
    await runInDurableObject(stub, (agent: RunAgent) => {
      agent.hooks = { now: () => clock.t, ledger: ledger.ledger };
    });
    await stub.start(run.id);
    return { stub, clock, run, item, ledger };
  }

  const heldCalls = (state: DurableObjectState) => Object.keys(state.storage.kv.get<Record<string, unknown>>("modelCalls") ?? {});

  test("the run's own checks come first: a busy or over-budget call never asks the Ledger", async () => {
    const { stub, ledger } = await startedAgent(1);
    await runInDurableObject(stub, async (agent: RunAgent) => {
      expect(await agent.reserveModelCall(2)).toEqual({ ok: false, reason: "budget" });
      expect(ledger.calls).toEqual([]);
      expect((await agent.reserveModelCall(0.1)).ok).toBe(true);
      expect((await agent.reserveModelCall(0.1)).ok).toBe(true);
      expect(await agent.reserveModelCall(0.1)).toEqual({ ok: false, reason: "busy" });
      expect(ledger.calls.filter((c) => c.op === "reserve")).toHaveLength(2);
    });
  });

  test("a Ledger refusal releases the run's hold and records factoryRefusal", async () => {
    const { stub, run, ledger } = await startedAgent(5);
    ledger.refuse = WEEK_REFUSAL;
    await runInDurableObject(stub, async (agent: RunAgent, state) => {
      expect(await agent.reserveModelCall(0.3)).toEqual({ ok: false, reason: "factory_budget" });
      expect(ledger.calls).toEqual([{ op: "reserve", estimateUsd: 0.3, who: { projectId: run.projectId, itemId: run.itemId, runId: run.id }, exempt: false }]);
      expect(heldCalls(state)).toEqual([]);
      expect(state.storage.kv.get("factoryRefusal")).toEqual(WEEK_REFUSAL);
      expect(state.storage.kv.get("budgetRefused")).toBeUndefined();
      // The run's slots are free: once the Ledger approves, two calls go out.
      ledger.refuse = null;
      expect((await agent.reserveModelCall(0.1)).ok).toBe(true);
      expect((await agent.reserveModelCall(0.1)).ok).toBe(true);
    });
  });

  // Review Focus 1: an unreachable Ledger is retryable, never a budget stop.
  test("a Ledger that throws releases the run's hold and reports unavailable", async () => {
    const { stub, ledger } = await startedAgent(5);
    ledger.fail.reserve = new Error("Ledger unreachable");
    await runInDurableObject(stub, async (agent: RunAgent, state) => {
      expect(await agent.reserveModelCall(0.3)).toEqual({ ok: false, reason: "unavailable" });
      expect(await agent.reserveModelCall(0.3)).toEqual({ ok: false, reason: "unavailable" });
      expect(heldCalls(state)).toEqual([]);
      expect(state.storage.kv.get("factoryRefusal")).toBeUndefined();
      expect(state.storage.kv.get("budgetRefused")).toBeUndefined();
      ledger.fail = {};
      expect((await agent.reserveModelCall(0.1)).ok).toBe(true);
      expect((await agent.reserveModelCall(0.1)).ok).toBe(true);
    });
  });

  test("recordAgentCall settles the Ledger hold with the call's cost", async () => {
    const { stub, item, ledger } = await startedAgent(5);
    // The model_calls row must be in D1 when the settle lands (the Ledger recomputes spend from D1).
    const rowsAtSettle: number[] = [];
    ledger.onSettle = async () => {
      rowsAtSettle.push((await listModelCalls(db, item.id)).length);
    };
    await runInDurableObject(stub, async (agent: RunAgent, state) => {
      const first = await agent.reserveModelCall(0.4);
      expect(first).toEqual({ ok: true, id: expect.any(String) });
      await agent.recordAgentCall({ ...USAGE, costUsd: 0.25 }, (first as { id: string }).id);
      expect(rowsAtSettle).toEqual([1]);
      expect(ledger.calls).toContainEqual({ op: "settle", id: "hold-1", usd: 0.25 });
      // A call that failed releases its Ledger hold instead.
      const second = await agent.reserveModelCall(0.4);
      await agent.releaseModelCall((second as { id: string }).id);
      expect(ledger.calls.filter((c) => c.op !== "reserve")).toEqual([
        { op: "settle", id: "hold-1", usd: 0.25 },
        { op: "release", id: "hold-2" },
      ]);
      // Each Ledger hold ends once: settling or releasing again does nothing more.
      await agent.recordAgentCall({ ...USAGE, costUsd: 0.25 }, (first as { id: string }).id);
      await agent.releaseModelCall((second as { id: string }).id);
      expect(ledger.calls.filter((c) => c.op !== "reserve")).toHaveLength(2);
      expect(heldCalls(state)).toEqual([]);
    });
  });

  test("a settle or release the Ledger fails on is logged, not thrown", async () => {
    const { stub, ledger } = await startedAgent(5);
    ledger.fail = { settle: new Error("down"), release: new Error("down") };
    await runInDurableObject(stub, async (agent: RunAgent, state) => {
      const first = await agent.reserveModelCall(0.1);
      const second = await agent.reserveModelCall(0.1);
      await agent.recordAgentCall(USAGE, (first as { id: string }).id);
      await agent.releaseModelCall((second as { id: string }).id);
      expect(heldCalls(state)).toEqual([]);
    });
  });

  test("at most two model calls are in flight; a third is refused as busy until one settles", async () => {
    const { stub } = await startedAgent(5);
    await runInDurableObject(stub, async (agent: RunAgent) => {
      const first = await agent.reserveModelCall(0.1);
      const second = await agent.reserveModelCall(0.1);
      expect(first.ok && second.ok).toBe(true);
      expect(await agent.reserveModelCall(0.1)).toEqual({ ok: false, reason: "busy" });
      // Settled by the call's recorded spend: room for one more.
      await agent.recordAgentCall({ ...USAGE, costUsd: 0.05 }, (first as { id: string }).id);
      const third = await agent.reserveModelCall(0.1);
      expect(third.ok).toBe(true);
      expect(await agent.reserveModelCall(0.1)).toEqual({ ok: false, reason: "busy" });
      // Released by a call that failed.
      await agent.releaseModelCall((second as { id: string }).id);
      expect((await agent.reserveModelCall(0.1)).ok).toBe(true);
    });
  });

  test("a call is refused when spend, what is held and its own estimate would pass the budget", async () => {
    const { stub } = await startedAgent(1);
    await runInDurableObject(stub, async (agent: RunAgent) => {
      // $0 spent + $0.60 for this call: within $1.
      const first = await agent.reserveModelCall(0.6);
      expect(first.ok).toBe(true);
      // $0.60 held + $0.60 more would pass $1: refused, and nothing is held for it.
      expect(await agent.reserveModelCall(0.6)).toEqual({ ok: false, reason: "budget" });
      expect((await agent.reserveModelCall(0.4)).ok).toBe(true);
    });
  });

  test("spend recorded frees the hold but counts itself; a run at its budget refuses even a free call", async () => {
    const { stub } = await startedAgent(1);
    await runInDurableObject(stub, async (agent: RunAgent) => {
      const first = await agent.reserveModelCall(0.8);
      expect(first.ok).toBe(true);
      await agent.recordAgentCall({ ...USAGE, costUsd: 0.5 }, (first as { id: string }).id);
      // $0.50 spent + $0.60 would pass $1; $0.50 spent + $0.50 doesn't.
      expect(await agent.reserveModelCall(0.6)).toEqual({ ok: false, reason: "budget" });
      const second = await agent.reserveModelCall(0.5);
      expect(second.ok).toBe(true);
      await agent.recordAgentCall({ ...USAGE, costUsd: 0.5 }, (second as { id: string }).id);
      expect(await agent.reserveModelCall(0)).toEqual({ ok: false, reason: "budget" });
    });
  });

  test("a reservation never settled (its call lost) expires after the call timeout, releasing its Ledger hold", async () => {
    const { stub, clock, ledger } = await startedAgent(5);
    await runInDurableObject(stub, async (agent: RunAgent) => {
      expect((await agent.reserveModelCall(0.1)).ok).toBe(true);
      expect((await agent.reserveModelCall(0.1)).ok).toBe(true);
      expect(await agent.reserveModelCall(0.1)).toEqual({ ok: false, reason: "busy" });
      clock.t += 10 * 60_000 + 1;
      expect((await agent.reserveModelCall(0.1)).ok).toBe(true);
      expect(ledger.calls.filter((c) => c.op !== "reserve")).toEqual([
        { op: "release", id: "hold-1" },
        { op: "release", id: "hold-2" },
      ]);
    });
  });

  test("an agent with no run refuses to build a context", async () => {
    const stub = env.RUN_AGENT.getByName("no-such-run");
    await runInDurableObject(stub, async (agent: RunAgent) => {
      await expect(agent.outboundContext()).rejects.toThrow();
    });
  });
});
