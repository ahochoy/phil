import { AIMessage, HumanMessage } from "@langchain/core/messages";
import { applyD1Migrations, type D1Migration } from "cloudflare:test";
import { env as workerEnv } from "cloudflare:workers";
import { afterEach, beforeAll, describe, expect, test, vi } from "vitest";
import { d1Sql } from "../../src/db/sql";
import type { Env } from "../../src/env";
import { DEFAULT_MODELS, describeError, makeChatModel, modelFor, streamReply, usageFrom } from "../../src/model/client";
import { FALLBACK_PRICE, priceFor, resetPriceCache } from "../../src/model/prices";

beforeAll(async () => {
  const { TEST_MIGRATIONS } = workerEnv as unknown as { TEST_MIGRATIONS: D1Migration[] };
  await applyD1Migrations(workerEnv.DB, TEST_MIGRATIONS);
});

const secret = (value: string) => ({ get: async () => value }) as unknown as SecretsStoreSecret;

const env = {
  OPENROUTER_KEY: secret("test-openrouter-key"),
  AI_GATEWAY_TOKEN: secret("test-gateway-token"),
  ACCOUNT_ID: "acct123",
  AI_GATEWAY_ID: "gw456",
} as unknown as Env;

const HAIKU = "anthropic/claude-haiku-5.5";

type Captured = { url: string; headers: Headers; body: Record<string, unknown> };

// Answers the next request with a minimal OpenAI-format chat completion and records what was sent.
function mockFetch(usage: Record<string, unknown> | undefined, responseHeaders: Record<string, string> = {}) {
  const captured: Captured[] = [];
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const request = new Request(input as RequestInfo, init);
    captured.push({ url: request.url, headers: request.headers, body: JSON.parse(await request.text()) });
    const completion = {
      id: "chatcmpl-1",
      object: "chat.completion",
      created: 1,
      model: HAIKU,
      choices: [{ index: 0, message: { role: "assistant", content: "hello" }, finish_reason: "stop" }],
      ...(usage ? { usage } : {}),
    };
    return new Response(JSON.stringify(completion), {
      status: 200,
      headers: { "content-type": "application/json", ...responseHeaders },
    });
  });
  return captured;
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe("modelFor", () => {
  test("modelFor uses the project override, then the default", () => {
    expect(DEFAULT_MODELS.converse).toBe("anthropic/claude-sonnet-5.5");
    expect(DEFAULT_MODELS.readiness).toBe("anthropic/claude-sonnet-5.5");
    expect(DEFAULT_MODELS.triage).toBe(HAIKU);
    expect(DEFAULT_MODELS.classify_mention).toBe(HAIKU);
    expect(DEFAULT_MODELS.match_ticket).toBe(HAIKU);
    expect(modelFor("triage", { models: { triage: "custom/model" } })).toBe("custom/model");
    expect(modelFor("triage", { models: { converse: "custom/model" } })).toBe(HAIKU);
    expect(modelFor("converse", {})).toBe("anthropic/claude-sonnet-5.5");
  });
});

describe("makeChatModel", () => {
  test("makeChatModel targets the gateway's openrouter URL with both auth headers", async () => {
    const captured = mockFetch({ prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 });
    const spies = (["log", "info", "warn", "error", "debug"] as const).map((m) => vi.spyOn(console, m));

    const model = await makeChatModel(env, { step: "triage", model: HAIKU, tag: { item: "item-1" } });
    await model.invoke("hi");

    expect(captured).toHaveLength(1);
    const [req] = captured;
    expect(req.url).toBe("https://gateway.ai.cloudflare.com/v1/acct123/gw456/openrouter/v1/chat/completions");
    expect(req.headers.get("authorization")).toBe("Bearer test-openrouter-key");
    expect(req.headers.get("cf-aig-authorization")).toBe("Bearer test-gateway-token");
    expect(JSON.parse(req.headers.get("cf-aig-metadata") ?? "")).toEqual({ item: "item-1", step: "triage" });
    expect(req.headers.has("cf-aig-collect-log-payload")).toBe(false);
    expect(req.body.model).toBe(HAIKU);
    expect(req.body.usage).toEqual({ include: true });

    const logged = JSON.stringify(spies.flatMap((s) => s.mock.calls));
    expect(logged).not.toContain("test-openrouter-key");
    expect(logged).not.toContain("test-gateway-token");
  });

  test("makeChatModel bounds each call: a 90 s timeout and at most 2 retries", async () => {
    const model = await makeChatModel(env, { step: "readiness", model: HAIKU, tag: { item: "item-1" } });
    expect(model.timeout).toBe(90_000);
    // maxRetries lives on the model's AsyncCaller, which LangChain marks protected.
    expect((model.caller as unknown as { maxRetries: number }).maxRetries).toBe(2);
  });

  test("a chat tag goes out as chat metadata", async () => {
    const captured = mockFetch(undefined);
    const model = await makeChatModel(env, { step: "converse", model: HAIKU, tag: { chat: "chat-9" } });
    await model.invoke("hi");
    expect(JSON.parse(captured[0].headers.get("cf-aig-metadata") ?? "")).toEqual({ chat: "chat-9", step: "converse" });
  });

  test("logPayloads false sends cf-aig-collect-log-payload: false", async () => {
    const captured = mockFetch(undefined);
    const model = await makeChatModel(env, { step: "triage", model: HAIKU, tag: { item: "i" }, logPayloads: false });
    await model.invoke("hi");
    expect(captured[0].headers.get("cf-aig-collect-log-payload")).toBe("false");
    expect(captured[0].headers.get("cf-aig-authorization")).toBe("Bearer test-gateway-token");
  });
});

describe("usageFrom", () => {
  test("usageFrom prefers usage.cost", async () => {
    mockFetch(
      {
        prompt_tokens: 1000,
        completion_tokens: 100,
        total_tokens: 1100,
        cost: 0.00123,
        prompt_tokens_details: { cached_tokens: 500, cache_write_tokens: 40 },
      },
      { "cf-aig-log-id": "log-abc" },
    );
    const model = await makeChatModel(env, { step: "triage", model: HAIKU, tag: { item: "i" } });
    const message = await model.invoke("hi");
    // LangChain's ChatOpenAI does not expose response headers, so gatewayLogId stays undefined.
    expect(usageFrom(message)).toEqual({
      inputTokens: 1000,
      outputTokens: 100,
      cacheReadTokens: 500,
      cacheWriteTokens: 40,
      costUsd: 0.00123,
    });
  });

  test("streamed usage arrives on the final chunk", async () => {
    const captured: Record<string, unknown>[] = [];
    const chunk = (body: Record<string, unknown>) =>
      `data: ${JSON.stringify({ id: "chatcmpl-1", object: "chat.completion.chunk", created: 1, model: HAIKU, ...body })}\n\n`;
    const sse = [
      chunk({ choices: [{ index: 0, delta: { role: "assistant", content: "Which " }, finish_reason: null }] }),
      chunk({ choices: [{ index: 0, delta: { content: "page?" }, finish_reason: null }] }),
      chunk({ choices: [{ index: 0, delta: {}, finish_reason: "stop" }] }),
      // OpenRouter sends usage, with its cost, on a last chunk that has no choices.
      chunk({
        choices: [],
        usage: { prompt_tokens: 1000, completion_tokens: 100, total_tokens: 1100, cost: 0.0042, prompt_tokens_details: { cached_tokens: 600 } },
      }),
      "data: [DONE]\n\n",
    ].join("");
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      captured.push(JSON.parse(await new Request(input as RequestInfo, init).text()));
      return new Response(sse, { status: 200, headers: { "content-type": "text/event-stream" } });
    });
    const model = await makeChatModel(env, { step: "converse", model: HAIKU, tag: { chat: "chat-1" } });

    const tokens: string[] = [];
    const { text, usage } = await streamReply(model, [new HumanMessage("hi")], (t) => tokens.push(t));

    expect(captured[0].stream).toBe(true);
    expect(captured[0].stream_options).toEqual({ include_usage: true });
    expect(tokens).toEqual(["Which ", "page?"]);
    expect(text).toBe("Which page?");
    expect(usage).toEqual({ inputTokens: 1000, outputTokens: 100, cacheReadTokens: 600, cacheWriteTokens: 0, costUsd: 0.0042 });
  });

  test("usageFrom falls back to the loaded price list with cache rates", async () => {
    await loadHaikuPrice();
    const message = new AIMessage({
      content: "x",
      usage_metadata: {
        input_tokens: 1000,
        output_tokens: 100,
        total_tokens: 1100,
        input_token_details: { cache_read: 500 },
      },
      response_metadata: { model_name: HAIKU },
    });
    const usage = usageFrom(message);
    // input_tokens includes the cached ones, so only the 500 uncached are charged at the input rate.
    expect(usage.costUsd).toBeCloseTo(500 * 1e-7 + 100 * 5e-7 + 500 * 1e-8, 12);
    expect(usage.cacheReadTokens).toBe(500);
    expect(usage.cacheWriteTokens).toBe(0);
    expect(usage.gatewayLogId).toBeUndefined();
  });

  test("usageFrom fallback charges cache writes at the write rate", async () => {
    await loadHaikuPrice();
    const message = new AIMessage({
      content: "x",
      usage_metadata: {
        input_tokens: 1000,
        output_tokens: 100,
        total_tokens: 1100,
        input_token_details: { cache_read: 300, cache_creation: 200 },
      },
      response_metadata: { model_name: HAIKU },
    });
    const usage = usageFrom(message);
    expect(usage.costUsd).toBeCloseTo(500 * 1e-7 + 300 * 1e-8 + 200 * 1.25e-7 + 100 * 5e-7, 12);
    expect(usage.cacheWriteTokens).toBe(200);
  });

  test("usageFrom with no cost for a model the list doesn't have charges the conservative fallback, not zero", async () => {
    await loadHaikuPrice();
    const message = new AIMessage({
      content: "x",
      usage_metadata: { input_tokens: 1000, output_tokens: 100, total_tokens: 1100 },
      response_metadata: { model_name: "someone/new-model" },
    });
    expect(usageFrom(message).costUsd).toBeCloseTo(1000 * FALLBACK_PRICE.in + 100 * FALLBACK_PRICE.out, 12);
  });
});

// Loads a price list holding only HAIKU into this isolate's memory, as a first lookup would.
async function loadHaikuPrice(): Promise<void> {
  resetPriceCache();
  const list = { data: [{ id: HAIKU, pricing: { prompt: "0.0000001", completion: "0.0000005", input_cache_read: "0.00000001", input_cache_write: "0.000000125" } }] };
  const { price } = await priceFor(HAIKU, { db: d1Sql(workerEnv.DB), fetchImpl: async () => Response.json(list) });
  expect(price).toEqual({ in: 1e-7, out: 5e-7, cacheRead: 1e-8, cacheWrite: 1.25e-7 });
}

describe("describeError", () => {
  test("adds the provider's own message that OpenRouter keeps in error.metadata.raw", () => {
    const err = Object.assign(new Error("400 Provider returned error"), {
      status: 400,
      error: {
        message: "Provider returned error",
        code: 400,
        metadata: { provider_name: "Anthropic", raw: '{"type":"error","error":{"message":"tool_choice not allowed"}}' },
      },
    });
    expect(describeError(err)).toBe(
      '400 Provider returned error (Anthropic: {"type":"error","error":{"message":"tool_choice not allowed"}})',
    );
  });

  test("is the plain message for any other error", () => {
    expect(describeError(new Error("GitHub get issue failed: 502"))).toBe("GitHub get issue failed: 502");
    expect(describeError("boom")).toBe("boom");
    expect(describeError(Object.assign(new Error("429"), { error: { metadata: { raw: 42 } } }))).toBe("429");
  });
});
