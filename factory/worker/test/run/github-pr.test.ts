import { beforeEach, describe, expect, test } from "vitest";
import type { Env } from "../../src/env";
import type { Plan } from "../../src/judge/judge";
import { githubPrClient, githubSafe, prBody } from "../../src/run/github-pr";
import { clearInstallationTokenCache } from "../../src/tickets/github";

type Call = { method: string; url: URL; headers: Headers; body: unknown };

function pemWrap(label: string, der: Uint8Array): string {
  const b64 = btoa(String.fromCharCode(...der));
  return `-----BEGIN ${label}-----\n${b64.match(/.{1,64}/g)!.join("\n")}\n-----END ${label}-----\n`;
}

async function fakeEnv(): Promise<Env> {
  const pair = (await crypto.subtle.generateKey(
    { name: "RSASSA-PKCS1-v1_5", modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: "SHA-256" },
    true,
    ["sign", "verify"],
  )) as CryptoKeyPair;
  const pem = pemWrap("PRIVATE KEY", new Uint8Array((await crypto.subtle.exportKey("pkcs8", pair.privateKey)) as ArrayBuffer));
  return { GITHUB_APP_ID: "12345", GITHUB_APP_PRIVATE_KEY: { get: async () => pem } } as unknown as Env;
}

// GitHub's API in memory: the installation-token dance, then whatever `routes` answers.
function makeFetch(routes: (call: Call) => unknown | undefined) {
  const calls: Call[] = [];
  const impl = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const request = new Request(input, init);
    const text = await request.text();
    const call: Call = { method: request.method, url: new URL(request.url), headers: request.headers, body: text ? JSON.parse(text) : undefined };
    calls.push(call);
    const json = (data: unknown, status = 200) => new Response(JSON.stringify(data), { status, headers: { "content-type": "application/json" } });
    if (call.method === "GET" && call.url.pathname === "/repos/o/r/installation") return json({ id: 9 });
    if (call.method === "POST" && call.url.pathname === "/app/installations/9/access_tokens") {
      return json({ token: "ghs_test", expires_at: new Date(Date.now() + 3600_000).toISOString() }, 201);
    }
    const answer = routes(call);
    if (answer instanceof Response) return answer;
    if (answer !== undefined) return json(answer);
    return json({ message: "Not Found" }, 404);
  }) as typeof fetch;
  return { calls, impl };
}

const PLAN: Plan = {
  task: "Add a gift-wrap option. Fixes #3 and closes HHA-9.",
  acceptanceCriteria: ["A gift-wrap checkbox shows at checkout", "The order records the choice"],
  installCommand: "npm ci",
  checkCommand: "npm test",
  question: null,
};

describe("githubSafe", () => {
  test.each([
    ["Fix #12 crash", "refs #12 crash"],
    ["Closing ABC-1", "refs ABC-1"],
    ["@team please", "@​team please"],
    ["fixing: o/r#3", "refs: o/r#3"],
    ["Completes HHA-4 and resolved https://x.test/1", "refs HHA-4 and refs https://x.test/1"],
    ["CLOSED #9", "refs #9"],
    ["Fix the crash in checkout", "Fix the crash in checkout"],
  ])("%s", (input, expected) => {
    expect(githubSafe(input)).toBe(expected);
  });
});

describe("prBody", () => {
  test("prBody references ticket without closing keywords", () => {
    const body = prBody({
      ticketKey: "HHA-1",
      ticketUrl: "https://linear.app/acme/issue/HHA-1",
      plan: PLAN,
      concerns: ["Resolves #4 only partly", "No test for the empty cart"],
      check: { ran: true, command: "npm test", exitCode: 0, skipped: null },
      rounds: 2,
      spentUsd: 1.234,
      strong: false,
    });
    expect(body.split("\n")).toContain("Ticket: HHA-1 (https://linear.app/acme/issue/HHA-1)");
    expect(body).not.toMatch(/\b(fix(e[sd]|ing)?|clos(e[sd]?|ing)|resolv(e[sd]?|ing)|complet(e[sd]?|ing))\b/i);
    expect(body).toContain("A gift-wrap checkbox shows at checkout");
    expect(body).toContain("The order records the choice");
    expect(body).toContain("⚠️ No test for the empty cart");
    expect(body).toContain("`npm test` passed");
  });

  test("a check that didn't run says why", () => {
    const body = prBody({
      ticketKey: "HHA-1",
      ticketUrl: "https://linear.app/acme/issue/HHA-1",
      plan: PLAN,
      concerns: [],
      check: { ran: false, command: "npm test", exitCode: null, skipped: "install failed (exit 1)" },
      rounds: 1,
      spentUsd: 0,
      strong: true,
    });
    expect(body).toContain("The check was not run: install failed (exit 1)");
  });
});

describe("githubPrClient", () => {
  beforeEach(() => clearInstallationTokenCache());

  test("openPullRequest posts draft flag", async () => {
    const { calls, impl } = makeFetch((c) =>
      c.method === "POST" && c.url.pathname === "/repos/o/r/pulls" ? { number: 7, html_url: "https://github.com/o/r/pull/7" } : undefined,
    );
    const client = githubPrClient(await fakeEnv(), impl);

    const pr = await client.openPullRequest("o/r", { head: "phil/hha-1", base: "main", title: "HHA-1: Gift wrap", body: "b", draft: true });

    expect(pr).toEqual({ number: 7, url: "https://github.com/o/r/pull/7" });
    const post = calls.find((c) => c.url.pathname === "/repos/o/r/pulls")!;
    expect(post.body).toEqual({ head: "phil/hha-1", base: "main", title: "HHA-1: Gift wrap", body: "b", draft: true });
    expect(post.headers.get("authorization")).toBe("Bearer ghs_test");
  });

  test("openPullRequest replayed after a lost response returns the PR that already exists", async () => {
    const { calls, impl } = makeFetch((c) => {
      if (c.method === "POST" && c.url.pathname === "/repos/o/r/pulls") {
        return Response.json(
          { message: "Validation Failed", errors: [{ resource: "PullRequest", code: "custom", message: "A pull request already exists for o:phil/hha-1." }] },
          { status: 422 },
        );
      }
      if (c.method === "GET" && c.url.pathname === "/repos/o/r/pulls" && c.url.searchParams.get("head") === "o:phil/hha-1" && c.url.searchParams.get("state") === "open") {
        return [{ number: 7, html_url: "https://github.com/o/r/pull/7" }];
      }
      return undefined;
    });
    const client = githubPrClient(await fakeEnv(), impl);

    const pr = await client.openPullRequest("o/r", { head: "phil/hha-1", base: "main", title: "t", body: "b", draft: false });

    expect(pr).toEqual({ number: 7, url: "https://github.com/o/r/pull/7" });
    expect(calls.some((c) => c.method === "GET" && c.url.pathname === "/repos/o/r/pulls")).toBe(true);
  });

  test("openPullRequest: any other 422 still fails", async () => {
    const { impl } = makeFetch((c) =>
      c.method === "POST" && c.url.pathname === "/repos/o/r/pulls"
        ? Response.json({ message: "Validation Failed", errors: [{ message: "No commits between main and phil/hha-1" }] }, { status: 422 })
        : undefined,
    );
    const client = githubPrClient(await fakeEnv(), impl);

    await expect(client.openPullRequest("o/r", { head: "phil/hha-1", base: "main", title: "t", body: "b", draft: false })).rejects.toThrow(/422/);
  });

  test("branchExists, defaultBranch and getPullRequest read the repo", async () => {
    const { calls, impl } = makeFetch((c) => {
      if (c.url.pathname === "/repos/o/r/git/ref/heads/phil/taken") return { ref: "refs/heads/phil/taken" };
      if (c.url.pathname === "/repos/o/r") return { default_branch: "trunk" };
      if (c.url.pathname === "/repos/o/r/pulls/7") return { state: "closed", merged: false, closed_at: "2026-12-01T10:00:00Z" };
      if (c.url.pathname === "/repos/o/r/pulls/8") {
        return { state: "open", merged: false, closed_at: null, head: { ref: "phil/hha-8" }, html_url: "https://github.com/o/r/pull/8" };
      }
      return undefined;
    });
    const client = githubPrClient(await fakeEnv(), impl);

    expect(await client.branchExists("o/r", "phil/taken")).toBe(true);
    expect(await client.branchExists("o/r", "phil/free")).toBe(false);
    expect(await client.defaultBranch("o/r")).toBe("trunk");
    expect(await client.getPullRequest("o/r", 7)).toEqual({ state: "closed", merged: false, closedAt: Date.parse("2026-12-01T10:00:00Z") });
    expect(await client.getPullRequest("o/r", 8)).toStrictEqual({
      state: "open",
      merged: false,
      closedAt: null,
      headRef: "phil/hha-8",
      url: "https://github.com/o/r/pull/8",
    });
    expect(calls.some((c) => c.url.pathname === "/repos/o/r/git/ref/heads/phil/free")).toBe(true);
  });

  test("a failing lookup throws instead of reading as a free branch", async () => {
    const { impl } = makeFetch(() => new Response("boom", { status: 500 }));
    const client = githubPrClient(await fakeEnv(), impl);
    await expect(client.branchExists("o/r", "phil/x")).rejects.toThrow(/500/);
  });
});
