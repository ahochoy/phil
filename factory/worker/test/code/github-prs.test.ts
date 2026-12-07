import { beforeEach, describe, expect, test } from "vitest";
import { logExcerpt, prChecks } from "../../src/code/github-prs";
import type { Env } from "../../src/env";
import { clearInstallationTokenCache } from "../../src/tickets/github";

type Call = { method: string; url: URL; headers: Headers; redirect: string };

function pemWrap(der: Uint8Array): string {
  const b64 = btoa(String.fromCharCode(...der));
  return `-----BEGIN PRIVATE KEY-----\n${b64.match(/.{1,64}/g)!.join("\n")}\n-----END PRIVATE KEY-----\n`;
}

async function fakeEnv(): Promise<Env> {
  const pair = (await crypto.subtle.generateKey(
    { name: "RSASSA-PKCS1-v1_5", modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: "SHA-256" },
    true,
    ["sign", "verify"],
  )) as CryptoKeyPair;
  const pem = pemWrap(new Uint8Array((await crypto.subtle.exportKey("pkcs8", pair.privateKey)) as ArrayBuffer));
  return { GITHUB_APP_ID: "12345", GITHUB_APP_SLUG: "phil-factory", GITHUB_APP_PRIVATE_KEY: { get: async () => pem } } as unknown as Env;
}

const json = (data: unknown, status = 200) => new Response(JSON.stringify(data), { status, headers: { "content-type": "application/json" } });

function makeFetch(routes: Record<string, () => Response>) {
  const calls: Call[] = [];
  const impl = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    calls.push({ method: init?.method ?? "GET", url, headers: new Headers(init?.headers), redirect: init?.redirect ?? "follow" });
    if (url.pathname === "/repos/acme/widgets/installation") return json({ id: 77 });
    if (url.pathname === "/app/installations/77/access_tokens") {
      return json({ token: "ghs_faketoken", expires_at: new Date(Date.now() + 3600_000).toISOString() }, 201);
    }
    const route = routes[`${url.host}${url.pathname}`];
    return route ? route() : json({ message: "unexpected" }, 500);
  }) as typeof fetch;
  return { calls, impl };
}

const SHA = "abcdef1234567890";
const API = "api.github.com/repos/acme/widgets";
const pull = () =>
  json({
    number: 7,
    title: "Add rate limit",
    state: "open",
    merged: false,
    mergeable_state: "unstable",
    html_url: "https://github.com/acme/widgets/pull/7",
    head: { ref: "phil/hha-12", sha: SHA },
    base: { ref: "main" },
  });

describe("prChecks", () => {
  beforeEach(() => clearInstallationTokenCache());

  test("shows the PR, its checks and statuses, and why the failed check failed", async () => {
    const log = [
      "2026-12-07T10:00:00.0000000Z Run npm test",
      "2026-12-07T10:00:01.0000000Z \u001b[31mFAIL\u001b[0m src/limit.test.ts",
      "2026-12-07T10:00:02.0000000Z ##[error]Process completed with exit code 1.",
    ].join("\n");
    const { calls, impl } = makeFetch({
      [`${API}/pulls/7`]: pull,
      [`${API}/commits/${SHA}/check-runs`]: () =>
        json({
          check_runs: [
            { id: 1, name: "lint", status: "completed", conclusion: "success", app: { slug: "github-actions" } },
            { id: 2, name: "test", status: "completed", conclusion: "failure", html_url: "https://github.com/acme/widgets/runs/2", output: { title: "1 failing test" }, app: { slug: "github-actions" } },
            { id: 3, name: "deploy preview", status: "in_progress", conclusion: null, app: { slug: "vercel" } },
          ],
        }),
      [`${API}/commits/${SHA}/status`]: () => json({ statuses: [{ context: "ci/legacy", state: "success", description: "ok", target_url: null }] }),
      [`${API}/check-runs/2/annotations`]: () => json([{ path: "src/limit.ts", start_line: 14, annotation_level: "failure", message: "expected 429, got 200" }]),
      [`${API}/actions/jobs/2/logs`]: () => new Response(null, { status: 302, headers: { location: "https://logs.example/job2.txt" } }),
      "logs.example/job2.txt": () => new Response(log),
    });

    const text = await prChecks(await fakeEnv(), "acme/widgets", 7, impl);

    expect(text).toContain("PR #7: Add rate limit");
    expect(text).toContain("State: open. Branch phil/hha-12 into main, head abcdef1. Merge state: unstable.");
    expect(text).toContain("- lint: success");
    expect(text).toContain("- test: failure");
    expect(text).toContain("- deploy preview: in_progress");
    expect(text).toContain("- ci/legacy: success (ok)");
    expect(text).toContain('Failed check "test" (failure) https://github.com/acme/widgets/runs/2');
    expect(text).toContain("Summary: 1 failing test");
    expect(text).toContain("- failure src/limit.ts:14: expected 429, got 200");
    expect(text).toContain("##[error]Process completed with exit code 1.");
    expect(text).toContain("FAIL src/limit.test.ts");
    expect(text).not.toContain("2026-12-07T10");
    // No annotations or log are fetched for passing or unfinished checks.
    expect(calls.some((c) => c.url.pathname.includes("/check-runs/1/") || c.url.pathname.includes("/jobs/3/"))).toBe(false);
    // The log redirect is followed by hand, and the download URL gets no installation token.
    const logCall = calls.find((c) => c.url.pathname.endsWith("/jobs/2/logs"))!;
    expect(logCall.redirect).toBe("manual");
    expect(calls.find((c) => c.url.host === "logs.example")!.headers.get("authorization")).toBeNull();
  });

  test("names the missing permission and still shows what it can", async () => {
    const { impl } = makeFetch({
      [`${API}/pulls/7`]: pull,
      [`${API}/commits/${SHA}/check-runs`]: () => json({ message: "Resource not accessible by integration" }, 403),
      [`${API}/commits/${SHA}/status`]: () => json({ statuses: [] }),
    });
    const text = await prChecks(await fakeEnv(), "acme/widgets", 7, impl);
    expect(text).toContain("PR #7: Add rate limit");
    expect(text).toContain('the GitHub App lacks the "Checks: read" permission');
  });

  test("reports a missing Actions permission for the log, keeping the annotations", async () => {
    const { impl } = makeFetch({
      [`${API}/pulls/7`]: pull,
      [`${API}/commits/${SHA}/check-runs`]: () =>
        json({ check_runs: [{ id: 2, name: "test", status: "completed", conclusion: "timed_out", app: { slug: "github-actions" } }] }),
      [`${API}/commits/${SHA}/status`]: () => json({ statuses: [] }),
      [`${API}/check-runs/2/annotations`]: () => json([{ path: ".github", start_line: 1, annotation_level: "failure", message: "The job ran too long" }]),
      [`${API}/actions/jobs/2/logs`]: () => json({ message: "Resource not accessible by integration" }, 403),
    });
    const text = await prChecks(await fakeEnv(), "acme/widgets", 7, impl);
    expect(text).toContain("- failure .github:1: The job ran too long");
    expect(text).toContain('"Actions: read"');
  });

  test("says when the PR doesn't exist", async () => {
    const { impl } = makeFetch({ [`${API}/pulls/9`]: () => json({ message: "Not Found" }, 404) });
    expect(await prChecks(await fakeEnv(), "acme/widgets", 9, impl)).toBe("No pull request #9 in acme/widgets.");
  });
});

describe("logExcerpt", () => {
  test("keeps error lines and the end of a long log within the limit", () => {
    const lines = Array.from({ length: 500 }, (_, i) => (i === 100 ? "##[error]early failure" : `line ${i} ${"x".repeat(60)}`));
    const excerpt = logExcerpt(lines.join("\n"));
    expect(excerpt.length).toBeLessThanOrEqual(2500);
    expect(excerpt.startsWith("Error lines:\n##[error]early failure\nLog end:\n… ")).toBe(true);
    expect(excerpt).toContain("line 499");
    expect(excerpt).not.toContain("line 300 ");
  });

  test("puts error lines first when the log is short", () => {
    const excerpt = logExcerpt("setup\n##[error]boom\ndone");
    expect(excerpt.split("\n")).toEqual(["Error lines:", "##[error]boom", "Last 3 lines:", "setup", "##[error]boom", "done"]);
  });
});
