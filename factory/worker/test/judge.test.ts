import { applyD1Migrations, type D1Migration } from "cloudflare:test";
import { env } from "cloudflare:workers";
import type { BaseMessage } from "@langchain/core/messages";
import { afterEach, beforeAll, describe, expect, test, vi } from "vitest";
import type { ProjectContext } from "../src/context";
import type { Project, Step } from "../src/db/repo";
import { d1Sql } from "../src/db/sql";
import { JudgeError, classifyMention, matchTicket, readiness, ticketText, triage, type JudgeDeps } from "../src/judge/judge";
import type { Env } from "../src/env";
import type { Ticket } from "../src/tickets/types";
import readinessPrompt from "../src/judge/prompts/readiness.md";
import { FAKE_USAGE, ScriptedChatModel, type Scripted } from "./support/fake-chat-model";

const db = d1Sql(env.DB);

beforeAll(async () => {
  const { TEST_MIGRATIONS } = env as unknown as { TEST_MIGRATIONS: D1Migration[] };
  await applyD1Migrations(env.DB, TEST_MIGRATIONS);
});

afterEach(() => {
  vi.restoreAllMocks();
});

const project: Project = {
  id: "proj-1",
  name: "Acme",
  sourceKind: "github",
  sourceRef: "acme/app",
  repo: "acme/app",
  status: "active",
  specMd: "A tea shop.",
  contextMd: "Next.js storefront.",
  policyMd: "Card data never touches our servers.",
  settings: {},
};

const ctx: ProjectContext = {
  sections: [
    { label: "Spec", text: "A tea shop." },
    { label: "Policy", text: "Card data never touches our servers." },
  ],
};

function makeTicket(overrides: Partial<Ticket> = {}): Ticket {
  return {
    externalId: "101",
    externalKey: "#101",
    url: "https://github.com/acme/app/issues/101",
    title: "Add a gift-wrap option at checkout",
    body: "Customers can tick 'gift wrap' on the checkout page.",
    labels: ["phil"],
    state: "open",
    author: "alice",
    comments: [],
    ...overrides,
  };
}

// Deps whose model for every step is one scripted fake, with a fresh item tag so model calls can be counted.
function fakeDeps(script: Scripted[]): { deps: JudgeDeps; model: ScriptedChatModel; steps: Step[]; itemId: string } {
  const model = new ScriptedChatModel(script);
  const steps: Step[] = [];
  const itemId = crypto.randomUUID();
  const deps: JudgeDeps = {
    env: env as unknown as Env,
    db,
    project,
    tag: { item: itemId },
    model: async (step) => {
      steps.push(step);
      return model;
    },
  };
  return { deps, model, steps, itemId };
}

async function modelCalls(itemId: string) {
  return db.all<{ step: string; model: string; input_tokens: number; output_tokens: number }>(
    "SELECT step, model, input_tokens, output_tokens FROM model_calls WHERE item_id = ? ORDER BY at",
    [itemId],
  );
}

const text = (m: BaseMessage) => (typeof m.content === "string" ? m.content : JSON.stringify(m.content));

describe("readiness", () => {
  test("readiness returns questions from the model, capped at 3", async () => {
    const { deps, model, steps, itemId } = fakeDeps([
      {
        args: {
          ready: false,
          questions: ["Q1?", "Q2?", "Q3?", "Q4?", "Q5?"],
          missing: ["testable acceptance criteria", "designs for the gift-wrap option"],
        },
      },
    ]);
    const result = await readiness(deps, makeTicket(), ctx, "full");
    expect(result).toEqual({
      ready: false,
      questions: ["Q1?", "Q2?", "Q3?"],
      missing: ["testable acceptance criteria", "designs for the gift-wrap option"],
    });
    expect(steps).toEqual(["readiness"]);

    // Static instructions in the system message; the path, context and ticket in the user message.
    const [system, user] = model.prompts[0];
    expect(system.getType()).toBe("system");
    expect(text(system)).toContain("# Role: Readiness check");
    expect(text(system)).not.toContain("gift");
    expect(user.getType()).toBe("human");
    expect(text(user)).toContain("full");
    expect(text(user)).toContain("Add a gift-wrap option at checkout");
    expect(text(user)).toContain("A tea shop.");
    // Policy goes to readiness only on the high-risk path.
    expect(text(user)).not.toContain("Card data never touches our servers.");

    expect(await modelCalls(itemId)).toEqual([
      { step: "readiness", model: "anthropic/claude-sonnet-5.5", input_tokens: FAKE_USAGE.input_tokens, output_tokens: FAKE_USAGE.output_tokens },
    ]);
  });

  test("previous questions go in the human message, numbered, before the ticket", async () => {
    const { deps, model } = fakeDeps([{ args: { ready: true, questions: [], missing: [], summary: "Gift wrap at checkout." } }]);
    await readiness(deps, makeTicket(), ctx, "full", ["Which page?", "What copy?"]);
    const [system, user] = model.prompts[0];
    const human = text(user);
    expect(human).toContain("Phil previously asked:\n1. Which page?\n2. What copy?");
    expect(human.indexOf("Phil previously asked:")).toBeLessThan(human.indexOf("<ticket>"));
    expect(text(system)).not.toContain("Which page?");
  });

  test("without previous questions, nothing is added", async () => {
    const { deps, model } = fakeDeps([
      { args: { ready: true, questions: [], missing: [], summary: "Gift wrap at checkout." } },
      { args: { ready: true, questions: [], missing: [], summary: "Gift wrap at checkout." } },
    ]);
    await readiness(deps, makeTicket(), ctx, "full");
    await readiness(deps, makeTicket(), ctx, "full", []);
    for (const prompt of model.prompts) expect(text(prompt[1])).not.toContain("previously asked");
  });

  test("a goal agreed in chat goes in the human message, before the ticket", async () => {
    const { deps, model } = fakeDeps([{ args: { ready: true, questions: [], missing: [], summary: "Gift wrap at checkout." } }]);
    const agreed = { title: "Add gift wrap", body: "Gift wrap at checkout.\n\n## Acceptance criteria\n\n- A tickbox on checkout" };
    await readiness(deps, makeTicket(), ctx, "full", ["Which page?"], agreed);
    const [system, user] = model.prompts[0];
    const human = text(user);
    expect(human).toContain("Agreed in chat with the project owner:");
    expect(human).toContain("Add gift wrap");
    expect(human).toContain("- A tickbox on checkout");
    expect(human.indexOf("Agreed in chat with the project owner:")).toBeLessThan(human.indexOf("<ticket>"));
    expect(text(system)).not.toContain("A tickbox on checkout");
  });

  test("without an agreed goal, nothing about chat is added", async () => {
    const { deps, model } = fakeDeps([{ args: { ready: true, questions: [], missing: [], summary: "Gift wrap at checkout." } }]);
    await readiness(deps, makeTicket(), ctx, "full");
    expect(text(model.prompts[0][1])).not.toContain("Agreed in chat");
  });

  test("the readiness prompt never asks about a design's status", () => {
    expect(readinessPrompt).not.toContain("whether a design is final");
  });

  test("ready with questions is invalid: retried once, then the valid output wins", async () => {
    const { deps, itemId } = fakeDeps([
      { args: { ready: true, questions: ["Which page?"], missing: [], summary: "Gift wrap at checkout." } },
      { args: { ready: false, questions: ["Which page?"], missing: ["which page"] } },
    ]);
    expect(await readiness(deps, makeTicket(), ctx, "full")).toEqual({
      ready: false,
      questions: ["Which page?"],
      missing: ["which page"],
    });
    expect(await modelCalls(itemId)).toHaveLength(2);
  });

  test("ready with missing gaps is invalid", async () => {
    const { deps, itemId } = fakeDeps([
      { args: { ready: true, questions: [], missing: ["designs"], summary: "Gift wrap at checkout." } },
      { args: { ready: true, questions: [], missing: ["designs"], summary: "Gift wrap at checkout." } },
    ]);
    await expect(readiness(deps, makeTicket(), ctx, "full")).rejects.toBeInstanceOf(JudgeError);
    expect(await modelCalls(itemId)).toHaveLength(2);
  });

  test("not ready with no questions, twice, throws JudgeError and records both calls", async () => {
    const { deps, itemId } = fakeDeps([
      { args: { ready: false, questions: [], missing: ["acceptance criteria"] } },
      { args: { ready: false, questions: [], missing: [] } },
    ]);
    await expect(readiness(deps, makeTicket(), ctx, "full")).rejects.toBeInstanceOf(JudgeError);
    const calls = await modelCalls(itemId);
    expect(calls).toHaveLength(2);
    expect(calls.every((c) => c.input_tokens === FAKE_USAGE.input_tokens)).toBe(true);
  });

  test("high-risk readiness includes the Policy section", async () => {
    const { deps, model } = fakeDeps([{ args: { ready: true, questions: [], missing: [], summary: "Gift wrap at checkout." } }]);
    await readiness(deps, makeTicket(), ctx, "high_risk");
    expect(text(model.prompts[0][1])).toContain("Card data never touches our servers.");
  });

  test("invalid structured output twice throws JudgeError and records 2 model calls", async () => {
    const { deps, itemId } = fakeDeps([{ text: "I think it's ready." }, { args: { ready: "yes" } }]);
    await expect(readiness(deps, makeTicket(), ctx, "quick")).rejects.toBeInstanceOf(JudgeError);
    const calls = await modelCalls(itemId);
    expect(calls).toHaveLength(2);
    expect(calls.every((c) => c.step === "readiness" && c.input_tokens === FAKE_USAGE.input_tokens)).toBe(true);
  });

  test("one invalid output is retried, and both attempts are recorded", async () => {
    const { deps, itemId } = fakeDeps([{ text: "oops" }, { args: { ready: true, questions: [], missing: [], summary: "Gift wrap at checkout." } }]);
    expect(await readiness(deps, makeTicket(), ctx, "quick")).toEqual({
      ready: true,
      questions: [],
      missing: [],
      summary: "Gift wrap at checkout.",
    });
    expect(await modelCalls(itemId)).toHaveLength(2);
  });

  test("ready with an empty summary is invalid: retried, then the valid output wins", async () => {
    const { deps, itemId } = fakeDeps([
      { args: { ready: true, questions: [], missing: [], summary: "  " } },
      { args: { ready: true, questions: [], missing: [], summary: "A gift-wrap tickbox at checkout." } },
    ]);
    expect(await readiness(deps, makeTicket(), ctx, "full")).toEqual({
      ready: true,
      questions: [],
      missing: [],
      summary: "A gift-wrap tickbox at checkout.",
    });
    expect(await modelCalls(itemId)).toHaveLength(2);
  });

  test("ready with no summary, twice, throws JudgeError", async () => {
    const { deps } = fakeDeps([
      { args: { ready: true, questions: [], missing: [] } },
      { args: { ready: true, questions: [], missing: [], summary: "" } },
    ]);
    await expect(readiness(deps, makeTicket(), ctx, "full")).rejects.toBeInstanceOf(JudgeError);
  });

  test("not ready with a summary is invalid", async () => {
    const { deps, itemId } = fakeDeps([
      { args: { ready: false, questions: ["Which page?"], missing: ["which page"], summary: "Gift wrap." } },
      { args: { ready: false, questions: ["Which page?"], missing: ["which page"], summary: "" } },
    ]);
    expect(await readiness(deps, makeTicket(), ctx, "full")).toMatchObject({ ready: false, questions: ["Which page?"] });
    expect(await modelCalls(itemId)).toHaveLength(2);
  });

  test("the readiness prompt asks for a summary only when ready", () => {
    expect(readinessPrompt).toContain("`summary`");
  });
});

describe("triage", () => {
  test("triage returns the path and reasons, using the triage model", async () => {
    const { deps, model, steps, itemId } = fakeDeps([{ args: { path: "high_risk", reasons: ["Payments: changes checkout."] } }]);
    expect(await triage(deps, makeTicket(), ctx)).toEqual({ path: "high_risk", reasons: ["Payments: changes checkout."] });
    expect(steps).toEqual(["triage"]);
    expect(text(model.prompts[0][0])).toContain("# Role: Triage");
    expect((await modelCalls(itemId))[0]).toMatchObject({ step: "triage", model: "anthropic/claude-haiku-5.5" });
  });

  test("triage with no reasons is invalid", async () => {
    const { deps } = fakeDeps([{ args: { path: "quick", reasons: [] } }, { args: { path: "fast", reasons: ["x"] } }]);
    await expect(triage(deps, makeTicket(), ctx)).rejects.toBeInstanceOf(JudgeError);
  });
});

describe("classifyMention", () => {
  test("classifyMention returns the intent", async () => {
    const { deps, model, steps } = fakeDeps([{ args: { intent: "recheck" } }]);
    expect(await classifyMention(deps, "@phil details added")).toEqual({ intent: "recheck" });
    expect(steps).toEqual(["classify_mention"]);
    expect(text(model.prompts[0][1])).toContain("@phil details added");
  });
});

describe("matchTicket", () => {
  const candidates = [
    makeTicket({ externalId: "7", externalKey: "#7", title: "Checkout crashes on empty cart" }),
    makeTicket({ externalId: "8", externalKey: "#8", title: "Add PDF receipts" }),
  ];

  test("matchTicket returns a candidate's ID", async () => {
    const { deps, model, steps } = fakeDeps([{ args: { externalId: "7", why: "Same crash." } }]);
    expect(await matchTicket(deps, "Fix the empty-basket checkout error", candidates)).toEqual({ externalId: "7", why: "Same crash." });
    expect(steps).toEqual(["match_ticket"]);
    expect(text(model.prompts[0][1])).toContain("Add PDF receipts");
  });

  test("matchTicket treats an ID outside the candidates as invalid", async () => {
    const { deps, itemId } = fakeDeps([
      { args: { externalId: "99", why: "Looks similar." } },
      { args: { externalId: "100", why: "Looks similar." } },
    ]);
    await expect(matchTicket(deps, "Fix checkout", candidates)).rejects.toBeInstanceOf(JudgeError);
    expect(await modelCalls(itemId)).toHaveLength(2);
  });

  test("matchTicket with no candidates makes no model call", async () => {
    const { deps, steps } = fakeDeps([]);
    expect(await matchTicket(deps, "Fix checkout", [])).toEqual({ externalId: null, why: "There were no candidate tickets." });
    expect(steps).toEqual([]);
  });
});

describe("ticketText", () => {
  test("a huge ticket is truncated with a visible marker", () => {
    const out = ticketText(makeTicket({ body: "x".repeat(100_000) }));
    expect(out.length).toBeLessThanOrEqual(24_100);
    expect(out).toMatch(/\n…\(truncated: \d+ more characters\)$/);
    const more = Number(/truncated: (\d+) more/.exec(out)?.[1]);
    const marker = `\n…(truncated: ${more} more characters)`;
    // Exactly the budget is kept, and N counts everything cut.
    expect(out.length - marker.length).toBe(24_000);
    expect(more).toBe(ticketText(makeTicket({ body: "x".repeat(100_000) }), Infinity).length - 24_000);
  });

  test("a ticket within the budget is not truncated", () => {
    const out = ticketText(makeTicket());
    expect(out).toContain("Add a gift-wrap option at checkout");
    expect(out).toContain("Customers can tick 'gift wrap' on the checkout page.");
    expect(out).not.toContain("truncated");
  });

  test("Phil's own comments are excluded from ticketText", () => {
    const ticket = makeTicket({
      comments: [
        { id: "c1", author: { id: "phil-bot", isBot: true }, body: "I can't start this yet. I need: 1. Which page?", createdAt: "2026-12-01T10:00:00Z" },
        { id: "c2", author: { id: "alice", isBot: false }, body: "The checkout page.", createdAt: "2026-12-01T11:00:00Z" },
        { id: "c3", author: { id: "ci-bot", isBot: true }, body: "Build passed.", createdAt: "2026-12-01T12:00:00Z" },
        { id: "c4", author: { id: "phil-legacy", isBot: true }, body: "Queued (full path): gift wrap.", createdAt: "2026-12-01T13:00:00Z" },
      ],
    });
    const out = ticketText(ticket, 24_000, new Set(["phil-bot"]), new Set(["c4"]));
    expect(out).toContain("The checkout page.");
    expect(out).toContain("Build passed.");
    expect(out).not.toContain("I can't start this yet");
    expect(out).not.toContain("Queued (full path)");
  });
});

describe("gateway wiring", () => {
  test("without a model override, judge calls pass the project's logPayloads to the gateway", async () => {
    const sent: Request[] = [];
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      sent.push(new Request(input as RequestInfo, init));
      const completion = {
        id: "c",
        object: "chat.completion",
        created: 1,
        model: "anthropic/claude-haiku-5.5",
        choices: [
          {
            index: 0,
            finish_reason: "stop",
            message: {
              role: "assistant",
              content: null,
              tool_calls: [
                { id: "t1", type: "function", function: { name: "classify_mention", arguments: JSON.stringify({ intent: "status" }) } },
              ],
            },
          },
        ],
        usage: { prompt_tokens: 10, completion_tokens: 2, total_tokens: 12, cost: 0.0001 },
      };
      return new Response(JSON.stringify(completion), { status: 200, headers: { "content-type": "application/json" } });
    });
    const secret = (value: string) => ({ get: async () => value }) as unknown as SecretsStoreSecret;
    const fakeEnv = { OPENROUTER_KEY: secret("k"), AI_GATEWAY_TOKEN: secret("g"), ACCOUNT_ID: "a", AI_GATEWAY_ID: "gw" } as unknown as Env;
    const itemId = crypto.randomUUID();
    const deps: JudgeDeps = { env: fakeEnv, db, project: { ...project, settings: { logPayloads: false } }, tag: { item: itemId } };

    expect(await classifyMention(deps, "@phil status?")).toEqual({ intent: "status" });
    expect(sent).toHaveLength(1);
    expect(sent[0].headers.get("cf-aig-collect-log-payload")).toBe("false");
    expect(JSON.parse(sent[0].headers.get("cf-aig-metadata") ?? "")).toEqual({ item: itemId, step: "classify_mention" });
    const calls = await db.all<{ cost_usd: number }>("SELECT cost_usd FROM model_calls WHERE item_id = ?", [itemId]);
    expect(calls).toEqual([{ cost_usd: 0.0001 }]);
  });
});
