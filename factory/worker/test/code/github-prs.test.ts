import { beforeEach, describe, expect, test } from "vitest";
import { GithubPermissionError, logExcerpt, prChecks, rerunChecks } from "../../src/code/github-prs";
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

describe("rerunChecks", () => {
  beforeEach(() => clearInstallationTokenCache());

  const BRANCH = "phil/hha-12";
  const prRun = { event: "pull_request", head_branch: BRANCH, head_sha: SHA, pull_requests: [{ number: 7 }] };
  const workflowRuns = () =>
    json({
      workflow_runs: [
        { ...prRun, id: 11, name: "CI", status: "completed", conclusion: "failure" },
        { ...prRun, id: 12, name: "Lint", status: "completed", conclusion: "success" },
        { ...prRun, id: 13, name: "Deploy", status: "in_progress", conclusion: null },
        // A push to the PR's branch runs on the same commit, but isn't the PR's run.
        { ...prRun, id: 14, name: "Deploy on push", event: "push", pull_requests: [], status: "completed", conclusion: "failure" },
        // A run tied to another PR, even on the same branch, isn't this PR's.
        { ...prRun, id: 15, name: "Other PR CI", pull_requests: [{ number: 8 }], status: "completed", conclusion: "failure" },
        // A pull_request run with no PR listed (as a fork PR's are) counts by its event and branch.
        { ...prRun, id: 16, name: "Fork CI", pull_requests: [], status: "completed", conclusion: "failure" },
      ],
    });
  const suite = { head_sha: SHA, pull_requests: [] as Array<{ number: number }>, latest_check_runs_count: 1 };
  const suites = () =>
    json({
      check_suites: [
        // The Actions suites are rerun through the workflow runs above, not rerequested.
        { ...suite, id: 21, status: "completed", conclusion: "failure", app: { slug: "github-actions", name: "GitHub Actions" } },
        { ...suite, id: 22, status: "completed", conclusion: "failure", pull_requests: [{ number: 7 }], app: { slug: "vercel", name: "Vercel" } },
        { ...suite, id: 23, status: "completed", conclusion: "failure", latest_check_runs_count: 2, app: { slug: "codecov", name: "Codecov" } },
        { ...suite, id: 24, status: "completed", conclusion: "success", app: { slug: "sonar", name: "Sonar" } },
        // A suite another PR's: left alone.
        { ...suite, id: 25, status: "completed", conclusion: "failure", pull_requests: [{ number: 8 }], app: { slug: "other", name: "Other" } },
      ],
    });
  const created = () => new Response(null, { status: 201 });
  const routes = (extra: Record<string, () => Response> = {}) => ({
    [`${API}/pulls/7`]: pull,
    [`${API}/actions/runs`]: workflowRuns,
    [`${API}/commits/${SHA}/check-suites`]: suites,
    [`${API}/actions/runs/11/rerun-failed-jobs`]: created,
    [`${API}/actions/runs/11/rerun`]: created,
    [`${API}/actions/runs/12/rerun`]: created,
    [`${API}/actions/runs/16/rerun-failed-jobs`]: created,
    [`${API}/actions/runs/16/rerun`]: created,
    [`${API}/check-suites/22/rerequest`]: created,
    [`${API}/check-suites/23/rerequest`]: () => json({ message: "Unprocessable" }, 422),
    [`${API}/check-suites/24/rerequest`]: created,
    ...extra,
  });
  const posts = (calls: Call[]) => calls.filter((c) => c.method === "POST" && c.url.host === "api.github.com" && !c.url.pathname.startsWith("/app/")).map((c) => c.url.pathname);
  const notThisPr = ["/runs/14/", "/runs/15/", "/check-suites/25/"];

  test("with failed, reruns the PR's failed workflow runs' jobs and rerequests its other failed suites", async () => {
    const { calls, impl } = makeFetch(routes());
    const result = await rerunChecks(await fakeEnv(), "acme/widgets", 7, "failed", impl);

    const runsCall = calls.find((c) => c.url.pathname === "/repos/acme/widgets/actions/runs")!;
    expect(runsCall.url.searchParams.get("head_sha")).toBe(SHA);
    expect(posts(calls)).toEqual([
      "/repos/acme/widgets/actions/runs/11/rerun-failed-jobs",
      "/repos/acme/widgets/actions/runs/16/rerun-failed-jobs",
      "/repos/acme/widgets/check-suites/22/rerequest",
      "/repos/acme/widgets/check-suites/23/rerequest",
    ]);
    expect(posts(calls).some((p) => notThisPr.some((n) => p.includes(n)))).toBe(false);
    expect(result).toEqual({ rerun: ["CI", "Fork CI", "Vercel"], skipped: ["Codecov"], inProgress: ["Deploy"] });
  });

  test("with all, reruns every completed run of the PR, never one in progress or one not the PR's", async () => {
    const { calls, impl } = makeFetch(routes());
    const result = await rerunChecks(await fakeEnv(), "acme/widgets", 7, "all", impl);
    expect(posts(calls)).toEqual([
      "/repos/acme/widgets/actions/runs/11/rerun",
      "/repos/acme/widgets/actions/runs/12/rerun",
      "/repos/acme/widgets/actions/runs/16/rerun",
      "/repos/acme/widgets/check-suites/22/rerequest",
      "/repos/acme/widgets/check-suites/23/rerequest",
      "/repos/acme/widgets/check-suites/24/rerequest",
    ]);
    expect(result).toEqual({ rerun: ["CI", "Lint", "Fork CI", "Vercel", "Sonar"], skipped: ["Codecov"], inProgress: ["Deploy"] });
  });

  test("refuses a merged or closed PR, rerunning nothing", async () => {
    for (const [state, merged, text] of [
      ["closed", true, "PR #7 is merged; there's nothing to rerun."],
      ["closed", false, "PR #7 is closed; there's nothing to rerun."],
    ] as const) {
      clearInstallationTokenCache();
      const { calls, impl } = makeFetch(
        routes({ [`${API}/pulls/7`]: () => json({ number: 7, title: "x", state, merged, html_url: "", head: { ref: BRANCH, sha: SHA }, base: { ref: "main" } }) }),
      );
      await expect(rerunChecks(await fakeEnv(), "acme/widgets", 7, "failed", impl)).rejects.toThrow(text);
      expect(posts(calls)).toEqual([]);
    }
  });

  test("throws a permission error naming Actions: read and write on a 403", async () => {
    const { impl } = makeFetch(routes({ [`${API}/actions/runs/11/rerun-failed-jobs`]: () => json({ message: "Resource not accessible by integration" }, 403) }));
    const err = await rerunChecks(await fakeEnv(), "acme/widgets", 7, "failed", impl).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(GithubPermissionError);
    expect((err as Error).message).toContain('"Actions: read and write"');
  });

  test("a 403 for another reason fails with GitHub's own message, not a missing permission", async () => {
    const message = "Unable to re-run this workflow run because it was created over a month ago. @octocat";
    const { impl } = makeFetch(routes({ [`${API}/actions/runs/11/rerun-failed-jobs`]: () => json({ message }, 403) }));
    const err = await rerunChecks(await fakeEnv(), "acme/widgets", 7, "failed", impl).catch((e: unknown) => e);
    expect(err).not.toBeInstanceOf(GithubPermissionError);
    // GitHub's text is made safe like other GitHub text shown to people: no @mention.
    expect((err as Error).message).toBe("GitHub refused: Unable to re-run this workflow run because it was created over a month ago. @​octocat");
  });

  test("throws a permission error naming Checks: read and write when a rerequest is refused", async () => {
    const { impl } = makeFetch(routes({ [`${API}/check-suites/22/rerequest`]: () => json({ message: "Resource not accessible by integration" }, 403) }));
    const err = await rerunChecks(await fakeEnv(), "acme/widgets", 7, "failed", impl).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(GithubPermissionError);
    expect((err as Error).message).toContain('"Checks: read and write"');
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
