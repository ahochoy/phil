import { beforeAll, beforeEach, describe, expect, test } from "vitest";
import type { Env } from "../../src/env";
import { FALLBACK_PRICE } from "../../src/model/prices";
import { OMITTED_PART_TEXT, handleOutbound, type OutboundCtx } from "../../src/run/outbound";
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

// The run agent's side of a model call, as the handler sees it: each reservation granted (with the
// estimate it asked for), released, or settled by a recorded call.
function makeCtx(overrides: Partial<OutboundCtx> = {}) {
  const recorded: Recorded[] = [];
  const pending: Promise<unknown>[] = [];
  const reservations = { asked: [] as number[], released: [] as string[], recordedWith: [] as string[] };
  const ctx: OutboundCtx = {
    runId: "run-1",
    repo: "acme/widgets",
    registries: ["registry.npmjs.org"],
    roundToken: ROUND,
    pushBranch: "phil/run-1",
    pushSha: "a".repeat(40),
    pushFrom: null,
    buildModel: "m",
    // A price list that has one model; any other gets the fallback, as prices.ts does.
    priceOf: async (model) => (model === "anthropic/claude-sonnet-5.5" ? { in: 2e-6, out: 1e-5, cacheRead: 1e-7, cacheWrite: 2.5e-6 } : FALLBACK_PRICE),
    reserveModelCall: async (usd) => {
      reservations.asked.push(usd);
      return { ok: true, id: `r${reservations.asked.length}` };
    },
    releaseModelCall: async (id) => {
      reservations.released.push(id);
    },
    recordAgentCall: async (u, reservation) => {
      recorded.push(u);
      reservations.recordedWith.push(reservation);
    },
    waitUntil: (p) => {
      pending.push(p);
    },
    ...overrides,
  };
  return { ctx, recorded, reservations, settle: () => Promise.all(pending) };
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
      ["POST", "https://github.com/acme/widgets/git-upload-pack"],
      ["GET", "https://github.com/acme/widgets/info/refs?service=git-receive-pack"],
      ["GET", "https://github.com/ACME/Widgets.git/info/refs?service=git-upload-pack"],
      ["GET", "https://codeload.github.com/acme/widgets/tar.gz/refs/heads/main"],
    ] as const;
    for (const [method, url] of urls) {
      const { forwarded, impl } = makeFetch();
      const { ctx } = makeCtx();
      const request = new Request(url, {
        method,
        headers: { Authorization: "Bearer sandbox-made-up", "x-api-key": "k", "cf-aig-metadata": "{}", "cf-connecting-ip": "1.2.3.4", Cookie: "c=1" },
        body: method === "POST" ? "0000" : undefined,
      });
      const response = await handleOutbound(request, ctx, fakeEnv(), impl);
      expect(response.status, url).toBe(200);
      expect(forwarded, url).toHaveLength(1);
      expect(forwarded[0].url).toBe(url);
      expect(forwarded[0].headers.get("authorization")).toBe(basic);
      for (const name of ["x-api-key", "cf-aig-metadata", "cf-connecting-ip", "cookie"]) expect(forwarded[0].headers.get(name), name).toBeNull();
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

const Z40 = "0".repeat(40);
const A40 = "a".repeat(40);
const B40 = "b".repeat(40);
const Z64 = "0".repeat(64);
const A64 = "a".repeat(64);

function pkt(line: string): string {
  return (line.length + 4).toString(16).padStart(4, "0") + line;
}

// A receive-pack body: command pkt-lines, flush, then stand-in pack bytes.
function pushBody(commands: string[], pack = "PACK\u0000\u0001fake-pack-data"): string {
  return commands.map((c, i) => pkt(i === 0 ? `${c}\u0000report-status side-band-64k\n` : `${c}\n`)).join("") + "0000" + pack;
}

const receivePack = "https://github.com/acme/widgets.git/git-receive-pack";

async function push(body: string | ReadableStream<Uint8Array>, ctxOverrides: Partial<OutboundCtx> = {}, headers: Record<string, string> = {}) {
  const { forwarded, impl } = makeFetch();
  const response = await handleOutbound(
    new Request(receivePack, { method: "POST", headers: { "content-type": "application/x-git-receive-pack-request", ...headers }, body }),
    makeCtx(ctxOverrides).ctx,
    fakeEnv(),
    impl,
  );
  return { response, forwarded };
}

describe("handleOutbound: git push", () => {
  test("creating refs/heads/<pushBranch> is forwarded with the full body and the token", async () => {
    for (const [command, pushSha] of [
      [`${Z40} ${A40} refs/heads/phil/run-1`, A40],
      [`${Z64} ${A64} refs/heads/phil/run-1`, A64],
    ]) {
      const body = pushBody([command]);
      const { response, forwarded } = await push(body, { pushSha });
      expect(response.status, command).toBe(200);
      expect(forwarded).toHaveLength(1);
      expect(forwarded[0].body).toBe(body);
      expect(forwarded[0].headers.get("authorization")).toBe(basic);
    }
  });

  test("a push from a shallow clone (shallow lines first) is allowed", async () => {
    const body = pkt(`shallow ${B40}`) + pushBody([`${Z40} ${A40} refs/heads/phil/run-1`]);
    const { response, forwarded } = await push(body);
    expect(response.status).toBe(200);
    expect(forwarded[0].body).toBe(body);
  });

  test("a gzipped push body is checked and forwarded decompressed", async () => {
    const body = pushBody([`${Z40} ${A40} refs/heads/phil/run-1`]);
    const gz = new Blob([body]).stream().pipeThrough(new CompressionStream("gzip"));
    const { response, forwarded } = await push(gz, {}, { "content-encoding": "gzip" });
    expect(response.status).toBe(200);
    expect(forwarded[0].body).toBe(body);
    expect(forwarded[0].headers.get("content-encoding")).toBeNull();

    const bad = new Blob([pushBody([`${Z40} ${A40} refs/heads/main`])]).stream().pipeThrough(new CompressionStream("gzip"));
    expect((await push(bad, {}, { "content-encoding": "gzip" })).response.status).toBe(403);
  });

  test("the command list arriving in small pieces is still read", async () => {
    const body = pushBody([`${Z40} ${A40} refs/heads/phil/run-1`]);
    const bytes = new TextEncoder().encode(body);
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        for (let i = 0; i < bytes.length; i += 7) controller.enqueue(bytes.slice(i, i + 7));
        controller.close();
      },
    });
    const { response, forwarded } = await push(stream);
    expect(response.status).toBe(200);
    expect(forwarded[0].body).toBe(body);
  });

  test("pushes other than creating the run branch are refused", async () => {
    const cases: Record<string, string> = {
      "push to main": pushBody([`${Z40} ${A40} refs/heads/main`]),
      delete: pushBody([`${A40} ${Z40} refs/heads/phil/run-1`]),
      "tag push": pushBody([`${Z40} ${A40} refs/tags/phil/run-1`]),
      "update of existing ref": pushBody([`${B40} ${A40} refs/heads/phil/run-1`]),
      "two commands": pushBody([`${Z40} ${A40} refs/heads/phil/run-1`, `${Z40} ${B40} refs/heads/other`]),
      "branch prefix": pushBody([`${Z40} ${A40} refs/heads/phil/run-1-x`]),
      "mixed oid lengths": pushBody([`${Z40} ${A64} refs/heads/phil/run-1`]),
      "no commands": "0000PACK",
      "no flush": pkt(`${Z40} ${A40} refs/heads/phil/run-1\u0000report-status\n`),
      "flush beyond 64 KiB": pkt("shallow " + B40).repeat(1400) + pushBody([`${Z40} ${A40} refs/heads/phil/run-1`]),
      garbage: "hello world",
    };
    for (const [name, body] of Object.entries(cases)) {
      const { response, forwarded } = await push(body);
      expect(response.status, name).toBe(403);
      expect(forwarded, name).toHaveLength(0);
      await expectNoSecrets(response);
    }
  });

  test("only the pinned commit may be pushed", async () => {
    const pinned = await push(pushBody([`${Z40} ${A40} refs/heads/phil/run-1`]), { pushSha: A40 });
    expect(pinned.response.status).toBe(200);
    expect(pinned.forwarded).toHaveLength(1);

    const other = await push(pushBody([`${Z40} ${B40} refs/heads/phil/run-1`]), { pushSha: A40 });
    expect(other.response.status).toBe(403);
    expect(other.forwarded).toHaveLength(0);

    const unpinned = await push(pushBody([`${Z40} ${A40} refs/heads/phil/run-1`]), { pushSha: null });
    expect(unpinned.response.status).toBe(403);
    expect(unpinned.forwarded).toHaveLength(0);
    const adv = makeFetch();
    const info = await handleOutbound(
      new Request("https://github.com/acme/widgets.git/info/refs?service=git-receive-pack"),
      makeCtx({ pushSha: null }).ctx,
      fakeEnv(),
      adv.impl,
    );
    expect(info.status).toBe(403);
  });

  test("a revision's push may only move its PR branch from the recorded commit to the reviewed one", async () => {
    const C40 = "c".repeat(40);
    // pushFrom A (the PR's head when cloned), pushSha B (the revision's commit).
    const revision = { pushBranch: "phil/hh-7", pushSha: B40, pushFrom: A40 };
    const allowed = await push(pushBody([`${A40} ${B40} refs/heads/phil/hh-7`]), revision);
    expect(allowed.response.status).toBe(200);
    expect(allowed.forwarded).toHaveLength(1);

    const cases: Record<string, string> = {
      create: pushBody([`${Z40} ${B40} refs/heads/phil/hh-7`]),
      "from another commit": pushBody([`${C40} ${B40} refs/heads/phil/hh-7`]),
      "to another commit": pushBody([`${A40} ${C40} refs/heads/phil/hh-7`]),
      "another branch": pushBody([`${A40} ${B40} refs/heads/main`]),
      delete: pushBody([`${A40} ${Z40} refs/heads/phil/hh-7`]),
      "tag push": pushBody([`${A40} ${B40} refs/tags/phil/hh-7`]),
      "two commands": pushBody([`${A40} ${B40} refs/heads/phil/hh-7`, `${Z40} ${B40} refs/heads/other`]),
    };
    for (const [name, body] of Object.entries(cases)) {
      const { response, forwarded } = await push(body, revision);
      expect(response.status, name).toBe(403);
      expect(forwarded, name).toHaveLength(0);
    }
    // A recorded commit that isn't one (all zeros) allows nothing, not even a create.
    const zeroFrom = await push(pushBody([`${Z40} ${B40} refs/heads/phil/hh-7`]), { ...revision, pushFrom: Z40 });
    expect(zeroFrom.response.status).toBe(403);
    expect(zeroFrom.forwarded).toHaveLength(0);
  });

  test("push when pushBranch is null is refused on both endpoints", async () => {
    const { response, forwarded } = await push(pushBody([`${Z40} ${A40} refs/heads/phil/run-1`]), { pushBranch: null });
    expect(response.status).toBe(403);
    expect(forwarded).toHaveLength(0);

    const adv = makeFetch();
    const info = await handleOutbound(
      new Request("https://github.com/acme/widgets.git/info/refs?service=git-receive-pack"),
      makeCtx({ pushBranch: null }).ctx,
      fakeEnv(),
      adv.impl,
    );
    expect(info.status).toBe(403);
    expect(adv.forwarded).toHaveLength(0);

    // Clone and fetch still work without a push branch.
    const fetchOnly = makeFetch();
    const upload = await handleOutbound(
      new Request("https://github.com/acme/widgets.git/info/refs?service=git-upload-pack"),
      makeCtx({ pushBranch: null }).ctx,
      fakeEnv(),
      fetchOnly.impl,
    );
    expect(upload.status).toBe(200);
  });

  test("a command list past 64 KiB is refused even when it arrives in one chunk", async () => {
    const body = pkt("shallow " + B40).repeat(1400) + pushBody([`${Z40} ${A40} refs/heads/phil/run-1`]);
    const bytes = new TextEncoder().encode(body);
    const oneChunk = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(bytes);
        controller.close();
      },
    });
    const { response, forwarded } = await push(oneChunk);
    expect(response.status).toBe(403);
    expect(forwarded).toHaveLength(0);
  });

  test("an invalid gzip push body is a clean 400", async () => {
    const { response, forwarded } = await push("definitely not gzip", {}, { "content-encoding": "gzip" });
    expect(response.status).toBe(400);
    expect(forwarded).toHaveLength(0);
    await expectNoSecrets(response);
  });

  test("a gzip push that inflates past the cap is aborted, not forwarded whole", async () => {
    const head = new TextEncoder().encode(pushBody([`${Z40} ${A40} refs/heads/phil/run-1`]));
    const mib = new Uint8Array(1024 * 1024);
    let sent = 0;
    const plain = new ReadableStream<Uint8Array>({
      pull(controller) {
        if (sent === 0) controller.enqueue(head);
        else if (sent <= 65) controller.enqueue(mib);
        else controller.close();
        sent++;
      },
    });
    const { response, forwarded } = await push(plain.pipeThrough(new CompressionStream("gzip")), {}, { "content-encoding": "gzip" });
    expect(response.status).toBe(502);
    expect(forwarded).toHaveLength(0);
    await expectNoSecrets(response);
  });
});

describe("handleOutbound: registries", () => {
  test("npm allowed only when listed", async () => {
    const listed = makeFetch();
    const allowed = await handleOutbound(
      new Request("https://registry.npmjs.org/left-pad", {
        headers: { Authorization: "Bearer leaked", "Proxy-Authorization": "x", "x-api-key": "k", "cf-aig-metadata": "{}", "cf-worker": "w", Cookie: "c=1", Accept: "application/json" },
      }),
      makeCtx().ctx,
      fakeEnv(),
      listed.impl,
    );
    expect(allowed.status).toBe(200);
    expect(listed.forwarded).toHaveLength(1);
    expect(listed.forwarded[0].url).toBe("https://registry.npmjs.org/left-pad");
    for (const name of ["authorization", "proxy-authorization", "x-api-key", "cf-aig-metadata", "cf-worker", "cookie"]) {
      expect(listed.forwarded[0].headers.get(name), name).toBeNull();
    }
    expect(listed.forwarded[0].headers.get("accept")).toBe("application/json");

    const unlisted = makeFetch();
    const refused = await handleOutbound(new Request("https://registry.npmjs.org/left-pad"), makeCtx({ registries: ["pypi.org"] }).ctx, fakeEnv(), unlisted.impl);
    expect(refused.status).toBe(403);
    expect(unlisted.forwarded).toHaveLength(0);

    const lookalike = makeFetch();
    const spoof = await handleOutbound(new Request("https://registry.npmjs.org.evil.com/left-pad"), makeCtx().ctx, fakeEnv(), lookalike.impl);
    expect(spoof.status).toBe(403);
    expect(lookalike.forwarded).toHaveLength(0);
  });

  test("registries are read-only: only GET and HEAD", async () => {
    const head = makeFetch();
    expect((await handleOutbound(new Request("https://registry.npmjs.org/x", { method: "HEAD" }), makeCtx().ctx, fakeEnv(), head.impl)).status).toBe(200);
    for (const method of ["POST", "PUT", "DELETE", "PATCH"]) {
      const { forwarded, impl } = makeFetch();
      const response = await handleOutbound(
        new Request("https://registry.npmjs.org/x", { method, body: method === "DELETE" ? undefined : "{}" }),
        makeCtx().ctx,
        fakeEnv(),
        impl,
      );
      expect(response.status, method).toBe(403);
      expect(forwarded).toHaveLength(0);
    }
  });

  test("registry redirects are followed only to listed https hosts", async () => {
    const redirect = (location: string) => new Response(null, { status: 302, headers: { location } });
    const ctx = makeCtx({ registries: ["pypi.org", "files.pythonhosted.org"] }).ctx;

    const ok = makeFetch((f) =>
      f.url === "https://pypi.org/simple/x/" ? redirect("https://files.pythonhosted.org/packages/x.whl") : f.url.endsWith("/x.whl") ? redirect("/packages/y.whl") : new Response("wheel"),
    );
    const followed = await handleOutbound(new Request("https://pypi.org/simple/x/", { headers: { Authorization: "Bearer t" } }), ctx, fakeEnv(), ok.impl);
    expect(followed.status).toBe(200);
    expect(await followed.text()).toBe("wheel");
    expect(ok.forwarded.map((f) => f.url)).toEqual([
      "https://pypi.org/simple/x/",
      "https://files.pythonhosted.org/packages/x.whl",
      "https://files.pythonhosted.org/packages/y.whl",
    ]);
    expect(ok.forwarded.every((f) => f.headers.get("authorization") === null)).toBe(true);

    for (const location of ["https://evil.com/x", "http://files.pythonhosted.org/x", "https://u:p@files.pythonhosted.org/x", "https://files.pythonhosted.org:444/x"]) {
      const off = makeFetch((f) => (f.url === "https://pypi.org/simple/x/" ? redirect(location) : new Response("should not be fetched")));
      const response = await handleOutbound(new Request("https://pypi.org/simple/x/"), ctx, fakeEnv(), off.impl);
      expect(response.status, location).toBe(403);
      expect(off.forwarded, location).toHaveLength(1);
    }

    const loop = makeFetch(() => redirect("https://pypi.org/simple/x/"));
    expect((await handleOutbound(new Request("https://pypi.org/simple/x/"), ctx, fakeEnv(), loop.impl)).status).toBe(403);
    expect(loop.forwarded).toHaveLength(6);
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
    const { forwarded, impl } = makeFetch();
    const { ctx, reservations } = makeCtx({ reserveModelCall: async () => ({ ok: false, reason: "budget" }) });
    const response = await handleOutbound(modelRequest(chatUrl, { model: "m" }), ctx, fakeEnv(), impl);
    expect(response.status).toBe(402);
    expect(await response.json()).toEqual({ error: { message: "Budget reached" } });
    expect(forwarded).toHaveLength(0);
    expect(reservations.released).toEqual([]);
  });

  test("a call the factory budget refuses answers 402 and sends nothing upstream", async () => {
    const { forwarded, impl } = makeFetch();
    const { ctx, reservations } = makeCtx({ reserveModelCall: async () => ({ ok: false, reason: "factory_budget" }) });
    const response = await handleOutbound(modelRequest(chatUrl, { model: "m" }), ctx, fakeEnv(), impl);
    expect(response.status).toBe(402);
    expect(await response.json()).toEqual({ error: { message: "Factory budget reached" } });
    expect(forwarded).toHaveLength(0);
    expect(reservations.released).toEqual([]);
  });

  // Review Focus 1: an unreachable Ledger is retryable, never a budget stop.
  test("an unavailable budget check answers 429, not 402", async () => {
    const { forwarded, impl } = makeFetch();
    const { ctx, reservations } = makeCtx({ reserveModelCall: async () => ({ ok: false, reason: "unavailable" }) });
    const response = await handleOutbound(modelRequest(chatUrl, { model: "m" }), ctx, fakeEnv(), impl);
    expect(response.status).toBe(429);
    expect(await response.json()).toEqual({ error: { message: "Budget check unavailable. Try again shortly." } });
    expect(forwarded).toHaveLength(0);
    expect(reservations.released).toEqual([]);
  });

  test("a model call while two are already in flight is 429 and not forwarded", async () => {
    const { forwarded, impl } = makeFetch();
    const { ctx } = makeCtx({ reserveModelCall: async () => ({ ok: false, reason: "busy" }) });
    const response = await handleOutbound(modelRequest(chatUrl, { model: "m" }), ctx, fakeEnv(), impl);
    expect(response.status).toBe(429);
    expect((await response.json()) as unknown).toEqual({ error: { message: "Too many model calls at once: at most 2. Wait for one to finish." } });
    expect(forwarded).toHaveLength(0);
  });

  test("a model other than the run's build model is refused before anything is reserved", async () => {
    for (const model of ["openai/gpt-x", "M", "m "]) {
      const { forwarded, impl } = makeFetch();
      const { ctx, reservations } = makeCtx({ buildModel: "m" });
      const response = await handleOutbound(modelRequest(chatUrl, { model }), ctx, fakeEnv(), impl);
      expect(response.status, model).toBe(400);
      expect(await response.text()).toBe("this run's model calls must use model m\n");
      expect(forwarded).toHaveLength(0);
      expect(reservations.asked).toEqual([]);
    }
  });

  test("max_tokens is capped at 32,000 (set when missing) and OpenRouter's provider routing is removed", async () => {
    const cases: [Record<string, unknown>, Record<string, unknown>][] = [
      [{ max_tokens: 1_000_000 }, { max_tokens: 32_000 }],
      [{ max_tokens: 100 }, { max_tokens: 100 }],
      [{}, { max_tokens: 32_000 }],
      [{ max_tokens: "lots" }, { max_tokens: 32_000 }],
      [{ max_tokens: -5 }, { max_tokens: 32_000 }],
      [{ max_completion_tokens: 900_000 }, { max_completion_tokens: 32_000 }],
      [{ max_tokens: 64_000, max_completion_tokens: 500 }, { max_tokens: 32_000, max_completion_tokens: 500 }],
    ];
    for (const [given, expected] of cases) {
      const { forwarded, impl } = makeFetch(() => Response.json({ usage: { prompt_tokens: 1, completion_tokens: 1, cost: 0.001 } }));
      const request = modelRequest(chatUrl, { model: "m", provider: { order: ["cheap-host"], allow_fallbacks: true }, ...given });
      await (await handleOutbound(request, makeCtx().ctx, fakeEnv(), impl)).text();
      const sent = JSON.parse(forwarded[0].body) as Record<string, unknown>;
      expect(sent.provider, JSON.stringify(given)).toBeUndefined();
      expect({ max_tokens: sent.max_tokens, max_completion_tokens: sent.max_completion_tokens }, JSON.stringify(given)).toEqual({
        max_tokens: undefined,
        max_completion_tokens: undefined,
        ...expected,
      });
    }
  });

  test("each call reserves its input (body bytes / 2 at the input price) and the max_tokens cap at the output price; the recorded call settles it", async () => {
    const { impl } = makeFetch(() => Response.json({ usage: { prompt_tokens: 1, completion_tokens: 1, cost: 0.001 } }));
    const known = makeCtx({ buildModel: "anthropic/claude-sonnet-5.5" });
    const messages = [{ role: "user", content: "x".repeat(400_000) }];
    await (await handleOutbound(modelRequest(chatUrl, { model: "anthropic/claude-sonnet-5.5", messages }), known.ctx, fakeEnv(), impl)).text();
    await known.settle();
    const bytes = JSON.stringify({ model: "anthropic/claude-sonnet-5.5", messages }).length;
    // bytes / 2 * 2e-6 + 32,000 * 1e-5
    expect(known.reservations.asked[0]).toBeCloseTo((bytes / 2) * 2e-6 + 0.32, 9);
    expect(known.reservations.recordedWith).toEqual(["r1"]);
    expect(known.reservations.released).toEqual([]);

    // A model with no price: the conservative fallback, 32,000 * 75e-6 plus the input at 15e-6.
    const unknown = makeCtx({ buildModel: "someone/new-model" });
    await (await handleOutbound(modelRequest(chatUrl, { model: "someone/new-model" }), unknown.ctx, fakeEnv(), impl)).text();
    const small = JSON.stringify({ model: "someone/new-model" }).length;
    expect(unknown.reservations.asked[0]).toBeCloseTo(2.4 + (small / 2) * 15e-6, 9);
  });

  test("message parts other than text and tool calls or results (images, files, audio, URLs) become a text note, so the round goes on", async () => {
    const note = { type: "text", text: OMITTED_PART_TEXT };
    const cases: [unknown[], unknown[]][] = [
      [[{ type: "image_url", image_url: { url: "https://example.com/huge.png" } }], [note]],
      [[{ type: "text", text: "see" }, { type: "file", file: { file_data: "https://example.com/a.pdf" } }], [{ type: "text", text: "see" }, note]],
      [[{ type: "input_audio", input_audio: { data: "x" } }], [note]],
      [[{ type: "image", source: { type: "base64", media_type: "image/png", data: "iVBOR".repeat(1000) } }], [note]],
      [
        [{ type: "tool_result", tool_use_id: "t1", content: [{ type: "image", source: { type: "url", url: "https://e.com/x" } }] }],
        [{ type: "tool_result", tool_use_id: "t1", content: [note] }],
      ],
      [[{ text: "no type" }], [note]],
      [[{ type: "document", source: { type: "url", url: "https://example.com/a.pdf" } }], [note]],
    ];
    for (const [content, expected] of cases) {
      const { forwarded, impl } = makeFetch(() => Response.json({ usage: { prompt_tokens: 1, completion_tokens: 1, cost: 0.001 } }));
      const response = await handleOutbound(modelRequest(chatUrl, { model: "m", messages: [{ role: "user", content }] }), makeCtx().ctx, fakeEnv(), impl);
      expect(response.status, JSON.stringify(content)).toBe(200);
      expect(JSON.parse(forwarded[0].body).messages[0].content, JSON.stringify(content)).toEqual(expected);
      // Nothing the replaced part pointed at goes out.
      expect(forwarded[0].body).not.toContain("example.com");
      expect(forwarded[0].body).not.toContain("iVBOR");
    }
    const system = [{ type: "image", source: { type: "url", url: "https://e.com/x" } }];
    const { forwarded, impl } = makeFetch(() => Response.json({ usage: { prompt_tokens: 1, completion_tokens: 1, cost: 0.001 } }));
    const response = await handleOutbound(modelRequest(messagesUrl, { model: "m", system, messages: [] }), makeCtx().ctx, fakeEnv(), impl);
    expect(response.status).toBe(200);
    expect(JSON.parse(forwarded[0].body).system).toEqual([note]);
  });

  test("content that is neither text nor a list of parts is still refused", async () => {
    for (const messages of [[{ role: "user", content: 5 }], [{ role: "user", content: { type: "image" } }], "not a list", ["not an object"]]) {
      const { forwarded, impl } = makeFetch();
      const { ctx, reservations } = makeCtx();
      const response = await handleOutbound(modelRequest(chatUrl, { model: "m", messages }), ctx, fakeEnv(), impl);
      expect(response.status, JSON.stringify(messages)).toBe(400);
      expect(forwarded).toHaveLength(0);
      expect(reservations.asked).toEqual([]);
    }
  });

  test("text, tool calls and tool results pass, in both the chat-completions and messages shapes", async () => {
    const messages = [
      { role: "system", content: "rules" },
      { role: "user", content: [{ type: "text", text: "fix it", cache_control: { type: "ephemeral" } }] },
      { role: "assistant", content: "ok", tool_calls: [{ id: "c1", type: "function", function: { name: "read", arguments: "{}" } }] },
      { role: "tool", tool_call_id: "c1", content: "file text" },
      { role: "assistant", content: [{ type: "thinking", thinking: "hm", signature: "s" }, { type: "tool_use", id: "t1", name: "read", input: {} }] },
      { role: "user", content: [{ type: "tool_result", tool_use_id: "t1", content: [{ type: "text", text: "a" }] }] },
    ];
    const { forwarded, impl } = makeFetch(() => Response.json({ usage: { prompt_tokens: 1, completion_tokens: 1, cost: 0.001 } }));
    const response = await handleOutbound(modelRequest(chatUrl, { model: "m", messages, system: [{ type: "text", text: "s" }] }), makeCtx().ctx, fakeEnv(), impl);
    expect(response.status).toBe(200);
    expect(JSON.parse(forwarded[0].body).messages).toEqual(messages);
  });

  test("only function and custom tools pass; server tools and their tool_choice are refused", async () => {
    const good = [
      { tools: [{ type: "function", function: { name: "read", parameters: {} } }], tool_choice: "auto" },
      { tools: [{ type: "function", function: { name: "read" } }], tool_choice: { type: "function", function: { name: "read" } } },
      { tools: [{ name: "read", input_schema: { type: "object" } }], tool_choice: { type: "auto" } },
      { tools: [{ type: "custom", name: "read", input_schema: { type: "object" } }], tool_choice: { type: "tool", name: "read" } },
      { tools: [], tool_choice: "none" },
    ];
    for (const fields of good) {
      const { forwarded, impl } = makeFetch(() => Response.json({ usage: { prompt_tokens: 1, completion_tokens: 1, cost: 0.001 } }));
      const response = await handleOutbound(modelRequest(chatUrl, { model: "m", ...fields }), makeCtx().ctx, fakeEnv(), impl);
      expect(response.status, JSON.stringify(fields)).toBe(200);
      expect(JSON.parse(forwarded[0].body)).toMatchObject(fields);
    }
    const bad = [
      { tools: [{ type: "web_search_20250305", name: "web_search" }] },
      { tools: [{ type: "openrouter:web_search" }] },
      { tools: [{ type: "function", function: { name: "read" } }, { type: "code_interpreter" }] },
      { tools: [{ type: "function" }] },
      { tools: [{ name: "read" }] },
      { tools: "web" },
      { tool_choice: { type: "web_search" } },
      { tool_choice: "openrouter:web" },
      { tool_choice: { type: "tool" } },
    ];
    for (const fields of bad) {
      const { forwarded, impl } = makeFetch();
      const { ctx, reservations } = makeCtx();
      const response = await handleOutbound(modelRequest(chatUrl, { model: "m", ...fields }), ctx, fakeEnv(), impl);
      expect(response.status, JSON.stringify(fields)).toBe(400);
      expect(forwarded).toHaveLength(0);
      expect(reservations.asked).toEqual([]);
    }
  });

  test("a request body over 4 MiB is refused with 413 before anything is reserved", async () => {
    const { forwarded, impl } = makeFetch();
    const { ctx, reservations } = makeCtx();
    const response = await handleOutbound(modelRequest(chatUrl, { model: "m", messages: [{ role: "user", content: "x".repeat(4 * 1024 * 1024) }] }), ctx, fakeEnv(), impl);
    expect(response.status).toBe(413);
    expect(forwarded).toHaveLength(0);
    expect(reservations.asked).toEqual([]);
  });

  test("only known request fields go out: unknown ones, plugins and n are dropped, reasoning budgets are capped", async () => {
    const { forwarded, impl } = makeFetch(() => Response.json({ usage: { prompt_tokens: 1, completion_tokens: 1, cost: 0.001 } }));
    const kept = {
      model: "m",
      messages: [{ role: "user", content: "hi" }],
      system: "be brief",
      stream: true,
      stream_options: { include_usage: true },
      max_tokens: 1000,
      temperature: 0.2,
      top_p: 0.9,
      stop: ["END"],
      tools: [{ type: "function", function: { name: "read" } }],
      tool_choice: "auto",
      response_format: { type: "text" },
      reasoning_effort: "high",
    };
    const request = modelRequest(chatUrl, {
      ...kept,
      plugins: [{ id: "web" }],
      n: 8,
      transforms: ["middle-out"],
      some_new_field: "x",
      reasoning: { effort: "high", max_tokens: 900_000, exclude: false, sneaky: 1 },
      thinking: { type: "enabled", budget_tokens: 900_000, other: 1 },
    });
    await (await handleOutbound(request, makeCtx().ctx, fakeEnv(), impl)).text();
    expect(JSON.parse(forwarded[0].body)).toEqual({
      ...kept,
      usage: { include: true },
      reasoning: { effort: "high", max_tokens: 32_000, exclude: false },
      thinking: { type: "enabled", budget_tokens: 32_000 },
    });
  });

  test("a call that fails or comes back with an error releases its reservation and records nothing", async () => {
    const replies: (() => Response)[] = [
      () => Response.json({ error: { message: "rate limited" } }, { status: 429 }),
      () => {
        throw new Error("network down");
      },
    ];
    for (const reply of replies) {
      const { impl } = makeFetch(reply);
      const { ctx, recorded, reservations, settle } = makeCtx();
      const response = await handleOutbound(modelRequest(chatUrl, { model: "m" }), ctx, fakeEnv(), impl);
      expect(response.ok).toBe(false);
      await settle();
      expect(recorded).toEqual([]);
      expect(reservations.released).toEqual(["r1"]);
    }
  });

  test("forwards through the gateway with the real key and asks for usage", async () => {
    const { forwarded, impl } = makeFetch(() => Response.json({ usage: { prompt_tokens: 1, completion_tokens: 1 } }));
    const request = modelRequest(
      chatUrl,
      { model: "anthropic/claude-x", messages: [] },
      { Authorization: `Bearer ${ROUND}`, "x-api-key": ROUND, "cf-aig-custom-cost": "0", "cf-aig-metadata": "{}" },
    );
    const response = await handleOutbound(request, makeCtx({ buildModel: "anthropic/claude-x" }).ctx, fakeEnv(), impl);
    expect(response.status).toBe(200);
    const f = forwarded[0];
    expect(f.url).toBe("https://gateway.ai.cloudflare.com/v1/acct/gw/openrouter/v1/chat/completions");
    expect(f.headers.get("authorization")).toBe(`Bearer ${OPENROUTER_KEY}`);
    expect(f.headers.get("cf-aig-authorization")).toBe(`Bearer ${GATEWAY_TOKEN}`);
    expect(JSON.parse(f.headers.get("cf-aig-metadata")!)).toEqual({ run: "run-1", from: "sandbox" });
    expect(f.headers.get("cf-aig-custom-cost")).toBeNull();
    expect(f.headers.get("x-api-key")).toBeNull();
    expect(JSON.parse(f.body)).toEqual({ model: "anthropic/claude-x", messages: [], usage: { include: true }, max_tokens: 32_000 });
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
    const { ctx, recorded, settle } = makeCtx({ buildModel: "openai/gpt-x" });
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
    const { ctx, recorded, settle } = makeCtx({ buildModel: "anthropic/claude-x" });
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
    const { ctx, recorded, settle } = makeCtx({ buildModel: "openai/gpt-x" });
    const response = await handleOutbound(modelRequest(chatUrl, { model: "openai/gpt-x" }), ctx, fakeEnv(), impl);
    expect(await response.json()).toEqual(body);
    await settle();
    expect(recorded).toEqual([{ model: "openai/gpt-x", inputTokens: 100, outputTokens: 7, cacheReadTokens: 60, cacheWriteTokens: 10, costUsd: 0.0042 }]);
  });

  test("usage without a cost is priced from the price list for a listed model", async () => {
    const { impl } = makeFetch(() =>
      Response.json({ usage: { input_tokens: 1000, output_tokens: 100, cache_read_input_tokens: 2000, cache_creation_input_tokens: 400 } }),
    );
    const { ctx, recorded, settle } = makeCtx({ buildModel: "anthropic/claude-sonnet-5.5" });
    await (await handleOutbound(modelRequest(messagesUrl, { model: "anthropic/claude-sonnet-5.5" }), ctx, fakeEnv(), impl)).text();
    await settle();
    expect(recorded).toHaveLength(1);
    const r = recorded[0];
    expect({ ...r, costUsd: 0 }).toEqual({ model: "anthropic/claude-sonnet-5.5", inputTokens: 3400, outputTokens: 100, cacheReadTokens: 2000, cacheWriteTokens: 400, costUsd: 0 });
    // 1000 * 2e-6 + 2000 * 1e-7 + 400 * 2.5e-6 + 100 * 1e-5
    expect(r.costUsd).toBeCloseTo(0.002 + 0.0002 + 0.001 + 0.001, 12);
  });

  test("usage without a cost for an unknown model uses the conservative fallback price", async () => {
    const { impl } = makeFetch(() =>
      Response.json({ usage: { prompt_tokens: 1_000_000, completion_tokens: 1_000_000, prompt_tokens_details: { cached_tokens: 0 } } }),
    );
    const { ctx, recorded, settle } = makeCtx({ buildModel: "someone/new-model" });
    await (await handleOutbound(modelRequest(chatUrl, { model: "someone/new-model" }), ctx, fakeEnv(), impl)).text();
    await settle();
    expect(recorded).toHaveLength(1);
    expect(recorded[0].costUsd).toBeCloseTo(15 + 75, 9);
  });

  test("a price lookup that fails or gives an unusable rate falls back to the conservative price, for the hold and the record", async () => {
    const lookups: ((model: string) => Promise<{ in: number; out: number; cacheRead: number; cacheWrite: number }>)[] = [
      async () => Promise.reject(new Error("d1 down")),
      async () => ({ in: Number.NaN, out: 1e-5, cacheRead: 0, cacheWrite: 0 }),
      async () => ({ in: 2e-6, out: -1, cacheRead: 0, cacheWrite: 0 }),
    ];
    for (const priceOf of lookups) {
      const { impl } = makeFetch(() => Response.json({ usage: { prompt_tokens: 1_000_000, completion_tokens: 0 } }));
      const { ctx, reservations, recorded, settle } = makeCtx({ priceOf });
      await (await handleOutbound(modelRequest(chatUrl, { model: "m" }), ctx, fakeEnv(), impl)).text();
      await settle();
      const bytes = JSON.stringify({ model: "m" }).length;
      expect(reservations.asked[0]).toBeCloseTo((bytes / 2) * 15e-6 + 32_000 * 75e-6, 9);
      expect(recorded[0].costUsd).toBeCloseTo(15, 9);
    }
  });

  test("an ok model response with no usage at all records a flat $0.10", async () => {
    const streamNoUsage = 'data: {"choices":[{"delta":{"content":"hi"}}]}\n\ndata: [DONE]\n\n';
    const failing = () =>
      new Response(
        new ReadableStream({
          start(controller) {
            controller.enqueue(new TextEncoder().encode('data: {"choices":[]}\n\n'));
            controller.error(new Error("upstream reset"));
          },
        }),
        { headers: { "content-type": "text/event-stream" } },
      );
    const replies: (() => Response)[] = [
      () => new Response(streamNoUsage, { headers: { "content-type": "text/event-stream" } }),
      () => Response.json({ choices: [] }),
      () => new Response("not json"),
      failing,
    ];
    for (const reply of replies) {
      const { impl } = makeFetch(reply);
      const { ctx, recorded, settle } = makeCtx({ buildModel: "openai/gpt-x" });
      const response = await handleOutbound(modelRequest(chatUrl, { model: "openai/gpt-x", stream: true }), ctx, fakeEnv(), impl);
      await response.text().catch(() => {});
      await settle();
      expect(recorded).toEqual([{ model: "openai/gpt-x", inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, costUsd: 0.1 }]);
    }
  });

  test("prototype keys as model names are priced with the fallback, not NaN", async () => {
    for (const model of ["constructor", "__proto__", "toString", "hasOwnProperty"]) {
      const { impl } = makeFetch(() => Response.json({ usage: { prompt_tokens: 1_000_000, completion_tokens: 0 } }));
      const { ctx, recorded, settle } = makeCtx({ buildModel: model });
      await (await handleOutbound(modelRequest(chatUrl, { model }), ctx, fakeEnv(), impl)).text();
      await settle();
      expect(recorded, model).toHaveLength(1);
      expect(Number.isFinite(recorded[0].costUsd), model).toBe(true);
      expect(recorded[0].costUsd, model).toBeCloseTo(15, 9);
    }
  });

  test("a reported cost that is not a finite number >= 0 falls back to the estimate", async () => {
    // Raw JSON so 1e400 parses to Infinity.
    for (const cost of ["-1", '"0.5"', "null", '{"x":1}', '"NaN"', "1e400"]) {
      const { impl } = makeFetch(() => new Response(`{"usage":{"prompt_tokens":1000000,"completion_tokens":0,"cost":${cost}}}`));
      const { ctx, recorded, settle } = makeCtx({ buildModel: "someone/new-model" });
      await (await handleOutbound(modelRequest(chatUrl, { model: "someone/new-model" }), ctx, fakeEnv(), impl)).text();
      await settle();
      expect(recorded, cost).toHaveLength(1);
      expect(recorded[0].costUsd, cost).toBeCloseTo(15, 9);
    }
  });

  test("OpenRouter routing fields are removed so the billed model is the recorded one", async () => {
    const { forwarded, impl } = makeFetch(() => Response.json({ usage: { prompt_tokens: 1, completion_tokens: 1, cost: 0.001 } }));
    const request = modelRequest(chatUrl, { model: "openai/gpt-x", models: ["anthropic/claude-opus-x"], route: "fallback", provider: { allow_fallbacks: true } });
    await (await handleOutbound(request, makeCtx({ buildModel: "openai/gpt-x" }).ctx, fakeEnv(), impl)).text();
    const sent = JSON.parse(forwarded[0].body);
    expect(sent.models).toBeUndefined();
    expect(sent.route).toBeUndefined();
    expect(sent.provider).toBeUndefined();
    expect(sent.model).toBe("openai/gpt-x");
  });

  test("a model request without a model name is refused", async () => {
    for (const body of [{}, { model: "" }, { model: 5 }, { model: ["a"] }]) {
      const { forwarded, impl } = makeFetch();
      const response = await handleOutbound(modelRequest(chatUrl, body), makeCtx().ctx, fakeEnv(), impl);
      expect(response.status, JSON.stringify(body)).toBe(400);
      expect(forwarded).toHaveLength(0);
    }
  });

  test("an error response from the model is passed back and not charged", async () => {
    const { impl } = makeFetch(() => Response.json({ error: { message: "rate limited" } }, { status: 429 }));
    const { ctx, recorded, settle } = makeCtx();
    const response = await handleOutbound(modelRequest(chatUrl, { model: "m" }), ctx, fakeEnv(), impl);
    expect(response.status).toBe(429);
    await settle();
    expect(recorded).toEqual([]);
  });

  test("a body that is not JSON is refused", async () => {
    const { forwarded, impl } = makeFetch();
    const request = new Request(chatUrl, { method: "POST", headers: { Authorization: `Bearer ${ROUND}` }, body: "not json" });
    const response = await handleOutbound(request, makeCtx().ctx, fakeEnv(), impl);
    expect(response.status).toBe(400);
    expect(forwarded).toHaveLength(0);
  });
});
