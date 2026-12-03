import { beforeAll, beforeEach, describe, expect, test } from "vitest";
import type { Env } from "../../src/env";
import { handleOutbound, type OutboundCtx } from "../../src/run/outbound";
import { clearInstallationTokenCache } from "../../src/tickets/github";

const OPENROUTER_KEY = "sk-or-real-key-123";
const GATEWAY_TOKEN = "gw-real-token-456";
const INSTALL_TOKEN = "ghs_faketoken";
const ROUND = "round-token-abc";
const SECRETS = [OPENROUTER_KEY, GATEWAY_TOKEN, INSTALL_TOKEN];

function pemWrap(label: string, der: Uint8Array): string {
  const b64 = btoa(String.fromCharCode(...der));
  return `-----BEGIN ${label}-----\n${b64.match(/.{1,64}/g)!.join("\n")}\n-----END ${label}-----\n`;
}

let privateKeyPem = "";
beforeAll(async () => {
  const pair = (await crypto.subtle.generateKey(
    { name: "RSASSA-PKCS1-v1_5", modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: "SHA-256" },
    true,
    ["sign", "verify"],
  )) as CryptoKeyPair;
  privateKeyPem = pemWrap("PRIVATE KEY", new Uint8Array((await crypto.subtle.exportKey("pkcs8", pair.privateKey)) as ArrayBuffer));
});

beforeEach(() => clearInstallationTokenCache());

function fakeEnv(): Env {
  return {
    ACCOUNT_ID: "acct",
    AI_GATEWAY_ID: "gw",
    OPENROUTER_KEY: { get: async () => OPENROUTER_KEY },
    AI_GATEWAY_TOKEN: { get: async () => GATEWAY_TOKEN },
    GITHUB_APP_ID: "12345",
    GITHUB_APP_PRIVATE_KEY: { get: async () => privateKeyPem },
  } as unknown as Env;
}

type Forwarded = { method: string; url: string; headers: Headers; body: string };

// Answers the GitHub installation-token calls itself; every other request is recorded and answered by `reply`.
function makeFetch(reply: (f: Forwarded) => Response = () => new Response("upstream ok")) {
  const forwarded: Forwarded[] = [];
  const impl = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const request = new Request(input, init);
    const url = new URL(request.url);
    const json = (data: unknown, status = 200) => new Response(JSON.stringify(data), { status, headers: { "content-type": "application/json" } });
    if (url.hostname === "api.github.com" && url.pathname === "/repos/acme/widgets/installation") return json({ id: 77 });
    if (url.hostname === "api.github.com" && url.pathname === "/app/installations/77/access_tokens") {
      return json({ token: INSTALL_TOKEN, expires_at: new Date(Date.now() + 3600_000).toISOString() }, 201);
    }
    const f: Forwarded = { method: request.method, url: request.url, headers: request.headers, body: await request.text() };
    forwarded.push(f);
    return reply(f);
  }) as typeof fetch;
  return { forwarded, impl };
}

type Recorded = Parameters<OutboundCtx["recordAgentCall"]>[0];

function makeCtx(overrides: Partial<OutboundCtx> = {}) {
  const recorded: Recorded[] = [];
  const pending: Promise<unknown>[] = [];
  const ctx: OutboundCtx = {
    runId: "run-1",
    repo: "acme/widgets",
    registries: ["registry.npmjs.org"],
    roundToken: ROUND,
    budgetLeftUsd: async () => 1,
    recordAgentCall: async (u) => {
      recorded.push(u);
    },
    waitUntil: (p) => {
      pending.push(p);
    },
    ...overrides,
  };
  return { ctx, recorded, settle: () => Promise.all(pending) };
}

const basic = `Basic ${btoa(`x-access-token:${INSTALL_TOKEN}`)}`;

async function expectNoSecrets(response: Response) {
  const text = await response.text();
  for (const secret of SECRETS) expect(text).not.toContain(secret);
}

describe("handleOutbound: GitHub", () => {
  test("git to own repo gets basic token", async () => {
    const urls = [
      ["GET", "https://github.com/acme/widgets.git/info/refs?service=git-upload-pack"],
      ["POST", "https://github.com/acme/widgets.git/git-upload-pack"],
      ["POST", "https://github.com/acme/widgets.git/git-receive-pack"],
      ["GET", "https://github.com/acme/widgets/info/refs?service=git-receive-pack"],
      ["GET", "https://github.com/ACME/Widgets.git/info/refs?service=git-upload-pack"],
      ["GET", "https://codeload.github.com/acme/widgets/tar.gz/refs/heads/main"],
    ] as const;
    for (const [method, url] of urls) {
      const { forwarded, impl } = makeFetch();
      const { ctx } = makeCtx();
      const request = new Request(url, { method, headers: { Authorization: "Bearer sandbox-made-up" }, body: method === "POST" ? "0000" : undefined });
      const response = await handleOutbound(request, ctx, fakeEnv(), impl);
      expect(response.status, url).toBe(200);
      expect(forwarded, url).toHaveLength(1);
      expect(forwarded[0].url).toBe(url);
      expect(forwarded[0].headers.get("authorization")).toBe(basic);
      if (method === "POST") expect(forwarded[0].body).toBe("0000");
    }
  });

  test("git to another repo is 403", async () => {
    const urls = [
      "https://github.com/acme/widgets-other.git/info/refs?service=git-upload-pack",
      "https://github.com/acme/widget.git/info/refs?service=git-upload-pack",
      "https://github.com/other/widgets.git/git-upload-pack",
      "https://github.com.evil.com/acme/widgets.git/info/refs?service=git-upload-pack",
      "https://evil.com/github.com/acme/widgets.git/info/refs?service=git-upload-pack",
      "https://user:pass@github.com/acme/widgets.git/info/refs?service=git-upload-pack",
      "https://x-access-token@github.com/acme/widgets.git/info/refs?service=git-upload-pack",
      "http://github.com/acme/widgets.git/info/refs?service=git-upload-pack",
      "https://github.com:8443/acme/widgets.git/info/refs?service=git-upload-pack",
      "https://github.com/acme/widgets/settings",
      "https://github.com/acme/widgets.git.git/info/refs",
      "https://codeload.github.com/acme/widgets-other/tar.gz/main",
      "https://api.github.com/repos/acme/widgets",
    ];
    for (const url of urls) {
      const { forwarded, impl } = makeFetch();
      const response = await handleOutbound(new Request(url), makeCtx().ctx, fakeEnv(), impl);
      expect(response.status, url).toBe(403);
      expect(forwarded, url).toHaveLength(0);
      await expectNoSecrets(response);
    }
  });
});

describe("handleOutbound: registries", () => {
  test("npm allowed only when listed", async () => {
    const listed = makeFetch();
    const allowed = await handleOutbound(
      new Request("https://registry.npmjs.org/left-pad", { headers: { Authorization: "Bearer leaked", "Proxy-Authorization": "x" } }),
      makeCtx().ctx,
      fakeEnv(),
      listed.impl,
    );
    expect(allowed.status).toBe(200);
    expect(listed.forwarded).toHaveLength(1);
    expect(listed.forwarded[0].url).toBe("https://registry.npmjs.org/left-pad");
    expect(listed.forwarded[0].headers.get("authorization")).toBeNull();
    expect(listed.forwarded[0].headers.get("proxy-authorization")).toBeNull();

    const unlisted = makeFetch();
    const refused = await handleOutbound(new Request("https://registry.npmjs.org/left-pad"), makeCtx({ registries: ["pypi.org"] }).ctx, fakeEnv(), unlisted.impl);
    expect(refused.status).toBe(403);
    expect(unlisted.forwarded).toHaveLength(0);

    const lookalike = makeFetch();
    const spoof = await handleOutbound(new Request("https://registry.npmjs.org.evil.com/left-pad"), makeCtx().ctx, fakeEnv(), lookalike.impl);
    expect(spoof.status).toBe(403);
    expect(lookalike.forwarded).toHaveLength(0);
  });

  test("unknown host 403", async () => {
    const { forwarded, impl } = makeFetch();
    const response = await handleOutbound(new Request("https://example.com/"), makeCtx().ctx, fakeEnv(), impl);
    expect(response.status).toBe(403);
    expect(forwarded).toHaveLength(0);
    await expectNoSecrets(response);
  });
});

const chatUrl = "https://openrouter.ai/api/v1/chat/completions";
const messagesUrl = "https://openrouter.ai/api/v1/messages";

function modelRequest(url: string, body: unknown, headers: Record<string, string> = { Authorization: `Bearer ${ROUND}` }): Request {
  return new Request(url, { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body) });
}

describe("handleOutbound: model calls", () => {
  test("model call without round token 401", async () => {
    const cases: [Record<string, string>, Partial<OutboundCtx>][] = [
      [{}, {}],
      [{ Authorization: "Bearer wrong" }, {}],
      [{ Authorization: `Bearer ${ROUND.slice(0, -1)}` }, {}],
      [{ Authorization: `Bearer ${ROUND}x` }, {}],
      [{ Authorization: ROUND }, {}],
      [{ Authorization: `Bearer ${ROUND}` }, { roundToken: null }],
      [{ Authorization: "Bearer " }, { roundToken: "" }],
    ];
    for (const [headers, overrides] of cases) {
      const { forwarded, impl } = makeFetch();
      const response = await handleOutbound(modelRequest(chatUrl, { model: "m" }, headers), makeCtx(overrides).ctx, fakeEnv(), impl);
      expect(response.status, JSON.stringify([headers, overrides])).toBe(401);
      expect(forwarded).toHaveLength(0);
      await expectNoSecrets(response);
    }
  });

  test("the round token is also accepted as x-api-key (Anthropic clients)", async () => {
    const { forwarded, impl } = makeFetch(() => Response.json({ usage: { input_tokens: 1, output_tokens: 1 } }));
    const response = await handleOutbound(modelRequest(messagesUrl, { model: "m" }, { "x-api-key": ROUND }), makeCtx().ctx, fakeEnv(), impl);
    expect(response.status).toBe(200);
    expect(forwarded[0].headers.get("x-api-key")).toBeNull();
  });

  test("other OpenRouter endpoints and methods are 403", async () => {
    for (const request of [
      new Request("https://openrouter.ai/api/v1/keys", { headers: { Authorization: `Bearer ${ROUND}` } }),
      new Request(chatUrl, { headers: { Authorization: `Bearer ${ROUND}` } }),
      modelRequest("https://openrouter.ai/api/v1/credits", {}),
    ]) {
      const { forwarded, impl } = makeFetch();
      const response = await handleOutbound(request, makeCtx().ctx, fakeEnv(), impl);
      expect(response.status, request.url).toBe(403);
      expect(forwarded).toHaveLength(0);
    }
  });

  test("model call over budget 402 and not forwarded", async () => {
    for (const left of [0, -0.5]) {
      const { forwarded, impl } = makeFetch();
      const response = await handleOutbound(modelRequest(chatUrl, { model: "m" }), makeCtx({ budgetLeftUsd: async () => left }).ctx, fakeEnv(), impl);
      expect(response.status).toBe(402);
      expect(await response.json()).toEqual({ error: { message: "Budget reached" } });
      expect(forwarded).toHaveLength(0);
    }
  });

  test("forwards through the gateway with the real key and asks for usage", async () => {
    const { forwarded, impl } = makeFetch(() => Response.json({ usage: { prompt_tokens: 1, completion_tokens: 1 } }));
    const request = modelRequest(
      chatUrl,
      { model: "anthropic/claude-x", messages: [] },
      { Authorization: `Bearer ${ROUND}`, "x-api-key": ROUND, "cf-aig-custom-cost": "0", "cf-aig-metadata": "{}" },
    );
    const response = await handleOutbound(request, makeCtx().ctx, fakeEnv(), impl);
    expect(response.status).toBe(200);
    const f = forwarded[0];
    expect(f.url).toBe("https://gateway.ai.cloudflare.com/v1/acct/gw/openrouter/v1/chat/completions");
    expect(f.headers.get("authorization")).toBe(`Bearer ${OPENROUTER_KEY}`);
    expect(f.headers.get("cf-aig-authorization")).toBe(`Bearer ${GATEWAY_TOKEN}`);
    expect(JSON.parse(f.headers.get("cf-aig-metadata")!)).toEqual({ run: "run-1", from: "sandbox" });
    expect(f.headers.get("cf-aig-custom-cost")).toBeNull();
    expect(f.headers.get("x-api-key")).toBeNull();
    expect(JSON.parse(f.body)).toEqual({ model: "anthropic/claude-x", messages: [], usage: { include: true } });
  });

  test("streamed model call records usage from final chunk", async () => {
    const sse =
      'data: {"choices":[{"delta":{"content":"Hel"}}]}\n\n' +
      'data: {"choices":[{"delta":{"content":"lo"}}]}\n\n' +
      'data: {"usage":{"prompt_tokens":10,"completion_tokens":5,"cost":0.002}}\n\n' +
      "data: [DONE]\n\n";
    // Delivered in awkward pieces so lines split across chunks.
    const pieces = [sse.slice(0, 7), sse.slice(7, 60), sse.slice(60, 130), sse.slice(130)];
    const { impl } = makeFetch(
      () =>
        new Response(
          new ReadableStream({
            start(controller) {
              for (const p of pieces) controller.enqueue(new TextEncoder().encode(p));
              controller.close();
            },
          }),
          { headers: { "content-type": "text/event-stream" } },
        ),
    );
    const { ctx, recorded, settle } = makeCtx();
    const response = await handleOutbound(modelRequest(chatUrl, { model: "openai/gpt-x", stream: true }), ctx, fakeEnv(), impl);
    expect(await response.text()).toBe(sse);
    await settle();
    expect(recorded).toEqual([{ model: "openai/gpt-x", inputTokens: 10, outputTokens: 5, cacheReadTokens: 0, cacheWriteTokens: 0, costUsd: 0.002 }]);
  });

  test("streamed Anthropic messages call records usage from message_start and message_delta", async () => {
    const sse =
      "event: message_start\n" +
      'data: {"type":"message_start","message":{"usage":{"input_tokens":20,"cache_read_input_tokens":100,"cache_creation_input_tokens":30,"output_tokens":1}}}\n\n' +
      "event: content_block_delta\n" +
      'data: {"type":"content_block_delta","delta":{"type":"text_delta","text":"hi"}}\n\n' +
      "event: message_delta\n" +
      'data: {"type":"message_delta","usage":{"output_tokens":42,"cost":0.01}}\n\n' +
      "event: message_stop\n" +
      'data: {"type":"message_stop"}\n\n';
    const { impl } = makeFetch(() => new Response(sse, { headers: { "content-type": "text/event-stream" } }));
    const { ctx, recorded, settle } = makeCtx();
    const response = await handleOutbound(modelRequest(messagesUrl, { model: "anthropic/claude-x", stream: true }), ctx, fakeEnv(), impl);
    expect(await response.text()).toBe(sse);
    await settle();
    expect(recorded).toEqual([
      { model: "anthropic/claude-x", inputTokens: 150, outputTokens: 42, cacheReadTokens: 100, cacheWriteTokens: 30, costUsd: 0.01 },
    ]);
  });

  test("JSON model call records usage", async () => {
    const body = {
      choices: [{ message: { content: "hi" } }],
      usage: { prompt_tokens: 100, completion_tokens: 7, prompt_tokens_details: { cached_tokens: 60, cache_write_tokens: 10 }, cost: 0.0042 },
    };
    const { impl } = makeFetch(() => Response.json(body));
    const { ctx, recorded, settle } = makeCtx();
    const response = await handleOutbound(modelRequest(chatUrl, { model: "openai/gpt-x" }), ctx, fakeEnv(), impl);
    expect(await response.json()).toEqual(body);
    await settle();
    expect(recorded).toEqual([{ model: "openai/gpt-x", inputTokens: 100, outputTokens: 7, cacheReadTokens: 60, cacheWriteTokens: 10, costUsd: 0.0042 }]);
  });

  test("JSON model call without a reported cost records cost 0", async () => {
    const { impl } = makeFetch(() => Response.json({ usage: { input_tokens: 3, output_tokens: 4 } }));
    const { ctx, recorded, settle } = makeCtx();
    await (await handleOutbound(modelRequest(messagesUrl, { model: "anthropic/claude-x" }), ctx, fakeEnv(), impl)).text();
    await settle();
    expect(recorded).toEqual([{ model: "anthropic/claude-x", inputTokens: 3, outputTokens: 4, cacheReadTokens: 0, cacheWriteTokens: 0, costUsd: 0 }]);
  });

  test("a body that is not JSON is refused", async () => {
    const { forwarded, impl } = makeFetch();
    const request = new Request(chatUrl, { method: "POST", headers: { Authorization: `Bearer ${ROUND}` }, body: "not json" });
    const response = await handleOutbound(request, makeCtx().ctx, fakeEnv(), impl);
    expect(response.status).toBe(400);
    expect(forwarded).toHaveLength(0);
  });
});
