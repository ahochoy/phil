import { beforeEach, describe, expect, test } from "vitest";
import type { Env } from "../../src/env";
import { clearInstallationTokenCache, githubAdapter, parseGithubWebhook as parseWebhook } from "../../src/tickets/github";
import { BadSignatureError, ChangeRefusedError, MissingDeliveryError, TicketApiError, UnsupportedError, isRetryable, type TicketEvent } from "../../src/tickets/types";
import issueCommentMention from "../fixtures/github/issue_comment_mention.json";
import issueCommentOnPr from "../fixtures/github/issue_comment_on_pr.json";
import issueCommentOtherBot from "../fixtures/github/issue_comment_other_bot.json";
import issueCommentPhilBot from "../fixtures/github/issue_comment_phil_bot.json";
import issueCommentPlain from "../fixtures/github/issue_comment_plain.json";
import issuesClosed from "../fixtures/github/issues_closed.json";
import issuesEdited from "../fixtures/github/issues_edited.json";
import issuesLabeled from "../fixtures/github/issues_labeled.json";
import issuesReopened from "../fixtures/github/issues_reopened.json";
import issuesUnlabeled from "../fixtures/github/issues_unlabeled.json";
import pullRequestClosedMerged from "../fixtures/github/pull_request_closed_merged.json";
import pullRequestOpened from "../fixtures/github/pull_request_opened.json";

const SECRET = "test-webhook-secret";
const SLUG = "phil-factory";

const hex = (buf: ArrayBuffer) => [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join("");

async function sign(body: string, secret = SECRET): Promise<string> {
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return `sha256=${hex(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(body)))}`;
}

async function webhook(event: string, payload: unknown, opts: { signature?: string; delivery?: string } = {}): Promise<Request> {
  const body = JSON.stringify(payload);
  return new Request("https://factory.test/webhooks/github", {
    method: "POST",
    headers: {
      "X-GitHub-Event": event,
      "X-GitHub-Delivery": opts.delivery ?? "delivery-1",
      "X-Hub-Signature-256": opts.signature ?? (await sign(body)),
    },
    body,
  });
}

// The ticket events of parseWebhook; a pull request event comes back from parseWebhook itself.
async function parseGithubWebhook(request: Request, secret: string, slug: string): Promise<TicketEvent | null> {
  const event = await parseWebhook(request, secret, slug);
  if (event?.kind === "pr_closed") throw new Error("expected a ticket event");
  return event;
}

describe("parseGithubWebhook", () => {
  test("a bad signature throws BadSignatureError", async () => {
    const request = await webhook("issues", issuesClosed, { signature: await sign("something else") });
    await expect(parseGithubWebhook(request, SECRET, SLUG)).rejects.toBeInstanceOf(BadSignatureError);
  });

  test("a missing signature throws BadSignatureError", async () => {
    const request = new Request("https://factory.test/webhooks/github", {
      method: "POST",
      headers: { "X-GitHub-Event": "issues", "X-GitHub-Delivery": "d" },
      body: JSON.stringify(issuesClosed),
    });
    await expect(parseGithubWebhook(request, SECRET, SLUG)).rejects.toBeInstanceOf(BadSignatureError);
  });

  test("a missing or empty delivery id throws MissingDeliveryError (dedup keys on it)", async () => {
    const empty = await webhook("issues", issuesClosed, { delivery: "" });
    await expect(parseGithubWebhook(empty, SECRET, SLUG)).rejects.toBeInstanceOf(MissingDeliveryError);
    const body = JSON.stringify(issuesClosed);
    const missing = new Request("https://factory.test/webhooks/github", {
      method: "POST",
      headers: { "X-GitHub-Event": "issues", "X-Hub-Signature-256": await sign(body) },
      body,
    });
    await expect(parseGithubWebhook(missing, SECRET, SLUG)).rejects.toBeInstanceOf(MissingDeliveryError);
    // The signature still comes first: an unsigned request is a bad signature, whatever its headers.
    const unsigned = await webhook("issues", issuesClosed, { delivery: "", signature: await sign("other") });
    await expect(parseGithubWebhook(unsigned, SECRET, SLUG)).rejects.toBeInstanceOf(BadSignatureError);
  });

  test("issue_comment with @phil is a mention", async () => {
    const event = await parseGithubWebhook(await webhook("issue_comment", issueCommentMention), SECRET, SLUG);
    expect(event).toEqual({
      deliveryId: "delivery-1",
      kind: "mention",
      source: { kind: "github", ref: "acme/widgets" },
      ticket: {
        externalId: "42",
        externalKey: "acme/widgets#42",
        url: "https://github.com/acme/widgets/issues/42",
        title: "Crash on empty input",
      },
      actor: { id: "1002", isBot: false, isPhil: false, trusted: true },
      commentId: "900001",
      commentBody: "@phil please take a look at this",
    });
  });

  test("the source ref is the repo's full name in lowercase, so routing ignores case", async () => {
    const payload = { ...issueCommentMention, repository: { ...issueCommentMention.repository, full_name: "Acme/Widgets" } };
    const event = await parseGithubWebhook(await webhook("issue_comment", payload), SECRET, SLUG);
    expect(event?.source).toEqual({ kind: "github", ref: "acme/widgets" });
  });

  test("a comment without a mention is commented", async () => {
    const event = await parseGithubWebhook(await webhook("issue_comment", issueCommentPlain), SECRET, SLUG);
    expect(event?.kind).toBe("commented");
    expect(event?.commentBody).toBe("I can reproduce this on main.");
  });

  test("a comment by the app's bot has actor.isPhil true", async () => {
    const event = await parseGithubWebhook(await webhook("issue_comment", issueCommentPhilBot), SECRET, SLUG);
    expect(event?.actor).toEqual({ id: "7001", isBot: true, isPhil: true, trusted: false });
  });

  test("a comment by a Bot-type user has isBot true", async () => {
    const event = await parseGithubWebhook(await webhook("issue_comment", issueCommentOtherBot), SECRET, SLUG);
    expect(event?.actor).toEqual({ id: "7002", isBot: true, isPhil: false, trusted: false });
  });

  test("a comment is trusted only when its author_association is OWNER, MEMBER or COLLABORATOR", async () => {
    const withAssociation = (association: string | undefined) => ({
      ...issueCommentPlain,
      // The issue's association must not count for a comment.
      issue: { ...issueCommentPlain.issue, author_association: "OWNER" },
      comment: { ...issueCommentPlain.comment, author_association: association },
    });
    for (const [association, trusted] of [
      ["OWNER", true],
      ["MEMBER", true],
      ["COLLABORATOR", true],
      ["CONTRIBUTOR", false],
      ["FIRST_TIME_CONTRIBUTOR", false],
      ["FIRST_TIMER", false],
      ["MANNEQUIN", false],
      ["NONE", false],
      [undefined, false],
    ] as const) {
      const event = await parseGithubWebhook(await webhook("issue_comment", withAssociation(association)), SECRET, SLUG);
      expect([association, event?.actor.trusted]).toEqual([association, trusted]);
    }
  });

  test("an issues event is trusted from the issue's author_association", async () => {
    const untrusted = await parseGithubWebhook(await webhook("issues", issuesEdited), SECRET, SLUG);
    expect(untrusted?.actor.trusted).toBe(false);
    const owned = { ...issuesEdited, issue: { ...issuesEdited.issue, author_association: "COLLABORATOR" } };
    const trusted = await parseGithubWebhook(await webhook("issues", owned), SECRET, SLUG);
    expect(trusted?.actor.trusted).toBe(true);
  });

  test("an issues event by someone other than the issue's author is trusted; by the author, only with a trusted association", async () => {
    // The fixture's issue is by octo-reporter (1001, association NONE).
    const byMaintainer = await parseGithubWebhook(await webhook("issues", issuesReopened), SECRET, SLUG);
    expect(byMaintainer?.actor).toMatchObject({ id: "1002", trusted: true });

    const byAuthor = { ...issuesReopened, sender: issuesReopened.issue.user };
    const untrusted = await parseGithubWebhook(await webhook("issues", byAuthor), SECRET, SLUG);
    expect(untrusted?.actor).toMatchObject({ id: "1001", trusted: false });

    const byOwnerAuthor = { ...byAuthor, issue: { ...byAuthor.issue, author_association: "OWNER" } };
    const trusted = await parseGithubWebhook(await webhook("issues", byOwnerAuthor), SECRET, SLUG);
    expect(trusted?.actor.trusted).toBe(true);
  });

  test("issues labeled phil is labeled with label phil", async () => {
    const event = await parseGithubWebhook(await webhook("issues", issuesLabeled), SECRET, SLUG);
    expect(event?.kind).toBe("labeled");
    expect(event?.label).toBe("phil");
    expect(event?.actor.id).toBe("1002");
  });

  test("issues unlabeled is unlabeled", async () => {
    const event = await parseGithubWebhook(await webhook("issues", issuesUnlabeled), SECRET, SLUG);
    expect(event?.kind).toBe("unlabeled");
    expect(event?.label).toBe("phil");
  });

  test("issues closed is closed", async () => {
    const event = await parseGithubWebhook(await webhook("issues", issuesClosed), SECRET, SLUG);
    expect(event?.kind).toBe("closed");
  });

  test("issues reopened is reopened", async () => {
    const event = await parseGithubWebhook(await webhook("issues", issuesReopened), SECRET, SLUG);
    expect(event?.kind).toBe("reopened");
  });

  test("issues edited is edited", async () => {
    const event = await parseGithubWebhook(await webhook("issues", issuesEdited), SECRET, SLUG);
    expect(event?.kind).toBe("edited");
  });

  test("a merged pull_request on a phil/ branch parses to pr_closed with merged true", async () => {
    const event = await parseWebhook(await webhook("pull_request", pullRequestClosedMerged, { delivery: "d-pr" }), SECRET, SLUG);
    expect(event).toEqual({
      kind: "pr_closed",
      deliveryId: "d-pr",
      repo: "acme/widgets",
      prNumber: 43,
      prUrl: "https://github.com/Acme/Widgets/pull/43",
      merged: true,
      branch: "phil/fix-empty-input",
    });
    const unmerged = { ...pullRequestClosedMerged, pull_request: { ...pullRequestClosedMerged.pull_request, merged: false } };
    expect(await parseWebhook(await webhook("pull_request", unmerged), SECRET, SLUG)).toMatchObject({ kind: "pr_closed", merged: false });
  });

  test("pull_request opened, or closed on another branch, is ignored", async () => {
    expect(await parseGithubWebhook(await webhook("pull_request", pullRequestOpened), SECRET, SLUG)).toBeNull();
    const reopened = { ...pullRequestClosedMerged, action: "reopened" };
    expect(await parseGithubWebhook(await webhook("pull_request", reopened), SECRET, SLUG)).toBeNull();
    const other = { ...pullRequestClosedMerged, pull_request: { ...pullRequestClosedMerged.pull_request, head: { ref: "feature/x" } } };
    expect(await parseGithubWebhook(await webhook("pull_request", other), SECRET, SLUG)).toBeNull();
    const noHead = { ...pullRequestClosedMerged, pull_request: { ...pullRequestClosedMerged.pull_request, head: undefined } };
    expect(await parseGithubWebhook(await webhook("pull_request", noHead), SECRET, SLUG)).toBeNull();
  });

  test("comments on pull requests return null", async () => {
    expect(await parseGithubWebhook(await webhook("issue_comment", issueCommentOnPr), SECRET, SLUG)).toBeNull();
  });

  test("unhandled issue actions return null", async () => {
    expect(await parseGithubWebhook(await webhook("issues", { ...issuesClosed, action: "assigned" }), SECRET, SLUG)).toBeNull();
  });

  test("deliveryId comes from X-GitHub-Delivery", async () => {
    const event = await parseGithubWebhook(await webhook("issues", issuesClosed, { delivery: "abc-123" }), SECRET, SLUG);
    expect(event?.deliveryId).toBe("abc-123");
  });
});

// --- GitHub API ---

type Call = { method: string; url: URL; headers: Headers; body: unknown };

function pemWrap(label: string, der: ArrayBuffer | Uint8Array): string {
  const b64 = btoa(String.fromCharCode(...new Uint8Array(der)));
  return `-----BEGIN ${label}-----\n${b64.match(/.{1,64}/g)!.join("\n")}\n-----END ${label}-----\n`;
}

async function makeKey() {
  const pair = (await crypto.subtle.generateKey(
    { name: "RSASSA-PKCS1-v1_5", modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: "SHA-256" },
    true,
    ["sign", "verify"],
  )) as CryptoKeyPair;
  const pkcs8 = new Uint8Array((await crypto.subtle.exportKey("pkcs8", pair.privateKey)) as ArrayBuffer);
  return { pair, pkcs8Pem: pemWrap("PRIVATE KEY", pkcs8), pkcs1Pem: pemWrap("RSA PRIVATE KEY", pkcs8.slice(26)) };
}

function fakeEnv(privateKeyPem: string): Env {
  return {
    GITHUB_APP_ID: "12345",
    GITHUB_APP_SLUG: SLUG,
    GITHUB_APP_PRIVATE_KEY: { get: async () => privateKeyPem },
    GITHUB_WEBHOOK_SECRET: { get: async () => SECRET },
  } as unknown as Env;
}

const issueJson = (n: number, extra: Record<string, unknown> = {}) => ({
  number: n,
  title: `Issue ${n}`,
  body: `Body ${n}`,
  html_url: `https://github.com/acme/widgets/issues/${n}`,
  repository_url: "https://api.github.com/repos/acme/widgets",
  state: "open",
  labels: [{ name: "phil" }, "plain"],
  user: { login: "octo-reporter", id: 1001, type: "User" },
  ...extra,
});

function makeFetch(overrides: (call: Call) => unknown | undefined = () => undefined) {
  const calls: Call[] = [];
  const impl = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const request = new Request(input, init);
    const text = await request.text();
    const call: Call = { method: request.method, url: new URL(request.url), headers: request.headers, body: text ? JSON.parse(text) : undefined };
    calls.push(call);
    const json = (data: unknown, status = 200) => new Response(JSON.stringify(data), { status, headers: { "content-type": "application/json" } });
    const custom = overrides(call);
    if (custom !== undefined) return custom instanceof Response ? custom : json(custom);
    if (call.method === "GET" && call.url.pathname === "/repos/acme/widgets/installation") return json({ id: 77 });
    if (call.method === "POST" && call.url.pathname === "/app/installations/77/access_tokens") {
      return json({ token: "ghs_faketoken", expires_at: new Date(Date.now() + 3600_000).toISOString() }, 201);
    }
    return json({ message: "unexpected" }, 500);
  }) as typeof fetch;
  return { calls, impl };
}

const apiCalls = (calls: Call[]) => calls.filter((c) => !c.url.pathname.startsWith("/app/") && !c.url.pathname.endsWith("/installation"));

describe("githubAdapter", () => {
  beforeEach(() => clearInstallationTokenCache());

  test("postComment posts with an installation token and returns the comment id", async () => {
    const { pkcs8Pem } = await makeKey();
    const { calls, impl } = makeFetch((c) => (c.method === "POST" && c.url.pathname === "/repos/acme/widgets/issues/5/comments" ? { id: 555001 } : undefined));
    const adapter = githubAdapter(fakeEnv(pkcs8Pem), "acme/widgets", impl);

    const result = await adapter.postComment("5", "hello");

    expect(result).toEqual({ id: "555001" });
    const post = calls.find((c) => c.url.pathname === "/repos/acme/widgets/issues/5/comments")!;
    expect(post.method).toBe("POST");
    expect(post.body).toEqual({ body: "hello" });
    expect(post.headers.get("authorization")).toBe("Bearer ghs_faketoken");
    expect(post.url.origin).toBe("https://api.github.com");
  });

  test("the app JWT is RS256 signed with the app private key (PKCS#8)", async () => {
    const { pair, pkcs8Pem } = await makeKey();
    const { calls, impl } = makeFetch((c) => (c.url.pathname.endsWith("/comments") ? { id: 1 } : undefined));
    await githubAdapter(fakeEnv(pkcs8Pem), "acme/widgets", impl).postComment("5", "x");
    await expectValidJwt(calls[0].headers.get("authorization")!, pair.publicKey);
  });

  test("the app JWT also works with a PKCS#1 (BEGIN RSA PRIVATE KEY) key", async () => {
    const { pair, pkcs1Pem } = await makeKey();
    const { calls, impl } = makeFetch((c) => (c.url.pathname.endsWith("/comments") ? { id: 1 } : undefined));
    await githubAdapter(fakeEnv(pkcs1Pem), "acme/widgets", impl).postComment("5", "x");
    await expectValidJwt(calls[0].headers.get("authorization")!, pair.publicKey);
  });

  test("the installation token is cached across calls", async () => {
    const { pkcs8Pem } = await makeKey();
    const { calls, impl } = makeFetch((c) => (c.url.pathname.endsWith("/comments") ? { id: 1 } : undefined));
    const adapter = githubAdapter(fakeEnv(pkcs8Pem), "acme/widgets", impl);
    await adapter.postComment("5", "one");
    await adapter.postComment("5", "two");
    expect(calls.filter((c) => c.url.pathname === "/app/installations/77/access_tokens")).toHaveLength(1);
  });

  test("an installation token within a minute of expiry is refreshed", async () => {
    const { pkcs8Pem } = await makeKey();
    let tokens = 0;
    const { calls, impl } = makeFetch((c) => {
      if (c.url.pathname.endsWith("/comments")) return { id: 1 };
      if (c.url.pathname === "/app/installations/77/access_tokens") {
        tokens += 1;
        return new Response(JSON.stringify({ token: `ghs_${tokens}`, expires_at: new Date(Date.now() + 30_000).toISOString() }), { status: 201 });
      }
      return undefined;
    });
    const adapter = githubAdapter(fakeEnv(pkcs8Pem), "acme/widgets", impl);
    await adapter.postComment("5", "one");
    await adapter.postComment("5", "two");
    expect(tokens).toBe(2);
    expect(apiCalls(calls)[1].headers.get("authorization")).toBe("Bearer ghs_2");
  });

  test("searchTickets strips injected qualifiers and drops results from other repos", async () => {
    const { pkcs8Pem } = await makeKey();
    const { calls, impl } = makeFetch((c) =>
      c.url.pathname === "/search/issues"
        ? { items: [issueJson(7), issueJson(99, { repository_url: "https://api.github.com/repos/other/x" })] }
        : undefined,
    );
    const tickets = await githubAdapter(fakeEnv(pkcs8Pem), "acme/widgets", impl).searchTickets("foo repo:other/x OR is:pr NOT bar AND baz", {
      limit: 5,
    });
    const q = calls.find((c) => c.url.pathname === "/search/issues")!.url.searchParams.get("q")!;
    expect(q).toBe("foo bar baz repo:acme/widgets is:issue is:open");
    expect(q).not.toContain("other/x");
    expect(tickets.map((t) => t.externalId)).toEqual(["7"]);
  });

  test("recentOpenTickets drops issues from other repos", async () => {
    const { pkcs8Pem } = await makeKey();
    const { impl } = makeFetch((c) =>
      c.url.pathname === "/repos/acme/widgets/issues"
        ? [issueJson(1), issueJson(2, { repository_url: "https://api.github.com/repos/other/x" })]
        : undefined,
    );
    const tickets = await githubAdapter(fakeEnv(pkcs8Pem), "acme/widgets", impl).recentOpenTickets(10);
    expect(tickets.map((t) => t.externalId)).toEqual(["1"]);
  });

  test("search and recent keep issues whose repo name has capitals (repo is stored lowercase)", async () => {
    const { pkcs8Pem } = await makeKey();
    const capitalised = { repository_url: "https://api.github.com/repos/Acme/Widgets" };
    const { impl } = makeFetch((c) =>
      c.url.pathname === "/search/issues"
        ? { items: [issueJson(7, capitalised)] }
        : c.url.pathname === "/repos/acme/widgets/issues"
          ? [issueJson(8, capitalised)]
          : undefined,
    );
    const adapter = githubAdapter(fakeEnv(pkcs8Pem), "acme/widgets", impl);
    const found = await adapter.searchTickets("crash", { limit: 5 });
    const recent = await adapter.recentOpenTickets(10);
    expect(found.map((t) => t.externalId)).toEqual(["7"]);
    expect(recent.map((t) => t.externalId)).toEqual(["8"]);
  });

  test("a traversal-style externalId throws before any fetch", async () => {
    const { pkcs8Pem } = await makeKey();
    const { calls, impl } = makeFetch();
    const adapter = githubAdapter(fakeEnv(pkcs8Pem), "acme/widgets", impl);
    for (const bad of ["1/../../x", "", "1a", "-1"]) {
      await expect(adapter.getTicket(bad)).rejects.toThrow("invalid issue number");
      await expect(adapter.postComment(bad, "x")).rejects.toThrow("invalid issue number");
      await expect(adapter.addLabel(bad, "l")).rejects.toThrow("invalid issue number");
      await expect(adapter.removeLabel(bad, "l")).rejects.toThrow("invalid issue number");
    }
    expect(calls).toHaveLength(0);
  });

  test("an invalid repo throws at construction", async () => {
    const { pkcs8Pem } = await makeKey();
    for (const bad of ["acme", "acme/widgets/extra", "../x", "a b/c", "acme/"]) {
      expect(() => githubAdapter(fakeEnv(pkcs8Pem), bad)).toThrow("invalid repo");
    }
  });

  test("the token request is limited to this repo", async () => {
    const { pkcs8Pem } = await makeKey();
    const { calls, impl } = makeFetch((c) => (c.url.pathname.endsWith("/comments") ? { id: 1 } : undefined));
    await githubAdapter(fakeEnv(pkcs8Pem), "acme/widgets", impl).postComment("5", "x");
    const tokenCall = calls.find((c) => c.url.pathname === "/app/installations/77/access_tokens")!;
    expect(tokenCall.body).toEqual({ repositories: ["widgets"] });
  });

  test("searchTickets with includeClosed drops is:open and keeps the repo and issue scope", async () => {
    const { pkcs8Pem } = await makeKey();
    const { calls, impl } = makeFetch((c) => (c.url.pathname === "/search/issues" ? { items: [issueJson(7, { state: "closed" })] } : undefined));
    const tickets = await githubAdapter(fakeEnv(pkcs8Pem), "acme/widgets", impl).searchTickets("login crash", { limit: 5, includeClosed: true });
    const q = calls.find((c) => c.url.pathname === "/search/issues")!.url.searchParams.get("q");
    expect(q).toBe("login crash repo:acme/widgets is:issue");
    expect(tickets.map((t) => [t.externalId, t.state])).toEqual([["7", "closed"]]);
  });

  test("searchTickets queries /search/issues scoped to open issues in the repo", async () => {
    const { pkcs8Pem } = await makeKey();
    const { calls, impl } = makeFetch((c) =>
      c.url.pathname === "/search/issues" ? { items: [issueJson(7), issueJson(8, { pull_request: {} })] } : undefined,
    );
    const tickets = await githubAdapter(fakeEnv(pkcs8Pem), "acme/widgets", impl).searchTickets("login crash", { limit: 5 });

    const search = calls.find((c) => c.url.pathname === "/search/issues")!;
    expect(search.url.searchParams.get("q")).toBe("login crash repo:acme/widgets is:issue is:open");
    expect(search.url.searchParams.get("per_page")).toBe("5");
    expect(search.headers.get("authorization")).toBe("Bearer ghs_faketoken");
    expect(tickets.map((t) => t.externalId)).toEqual(["7"]);
    expect(tickets[0]).toEqual({
      externalId: "7",
      externalKey: "acme/widgets#7",
      url: "https://github.com/acme/widgets/issues/7",
      title: "Issue 7",
      body: "Body 7",
      labels: ["phil", "plain"],
      state: "open",
      author: "octo-reporter",
      comments: [],
      planning: { status: "open", priority: null, estimate: null, dueDate: null, project: null, milestone: null, cycle: null, updatedAt: "" },
    });
  });

  test("github listTickets rejects a priority filter with UnsupportedError", async () => {
    const { pkcs8Pem } = await makeKey();
    const { calls, impl } = makeFetch((c) =>
      c.url.pathname === "/repos/acme/widgets/issues"
        ? [
            issueJson(1, { milestone: { number: 3, title: "v1.2" }, updated_at: "2026-12-01T10:00:00Z" }),
            issueJson(2, { pull_request: {} }),
          ]
        : undefined,
    );
    const adapter = githubAdapter(fakeEnv(pkcs8Pem), "acme/widgets", impl);
    await expect(adapter.listTickets({ priority: 1 })).rejects.toThrow(UnsupportedError);
    await expect(adapter.listTickets({ priority: 1 })).rejects.toThrow("priority isn't available on GitHub");
    for (const filters of [{ status: "x" }, { projectId: "p" }, { cycleId: "current" }, { dueBefore: "2026-12-31" }] as const) {
      await expect(adapter.listTickets(filters)).rejects.toThrow(`${Object.keys(filters)[0]} isn't available on GitHub`);
    }
    expect(apiCalls(calls)).toHaveLength(0);

    const tickets = await adapter.listTickets({ milestoneId: "3", label: "needs info", sort: "priority", limit: 99 });
    const list = apiCalls(calls)[0];
    expect(Object.fromEntries(list.url.searchParams)).toEqual({ state: "open", sort: "updated", per_page: "50", milestone: "3", labels: "needs info" });
    expect(tickets.map((t) => t.externalId)).toEqual(["1"]);
    expect(tickets[0].planning).toEqual({
      status: "open",
      priority: null,
      estimate: null,
      dueDate: null,
      project: null,
      milestone: { id: "3", name: "v1.2" },
      cycle: null,
      updatedAt: "2026-12-01T10:00:00Z",
    });
    await expect(adapter.listTickets({ milestoneId: "3&state=closed" })).rejects.toThrow("invalid milestone");

    // Milestone "none" is GitHub's own filter for issues in no milestone.
    await adapter.listTickets({ milestoneId: "none" });
    expect(apiCalls(calls).at(-1)!.url.searchParams.get("milestone")).toBe("none");
  });

  test("github findTicket accepts #12 and refuses other/repo#12", async () => {
    const { pkcs8Pem } = await makeKey();
    const { calls, impl } = makeFetch((c) => {
      if (c.url.pathname === "/repos/acme/widgets/issues/12") return issueJson(12);
      if (c.url.pathname === "/repos/acme/widgets/issues/12/comments") return [];
      if (c.url.pathname === "/repos/acme/widgets/issues/13") return new Response("{}", { status: 404 });
      if (c.url.pathname === "/repos/acme/widgets/issues/14") return issueJson(14, { pull_request: {} });
      return undefined;
    });
    const adapter = githubAdapter(fakeEnv(pkcs8Pem), "acme/widgets", impl);
    for (const key of ["#12", "12", "acme/widgets#12", "Acme/Widgets#12"]) expect((await adapter.findTicket(key))?.externalKey).toBe("acme/widgets#12");
    const before = apiCalls(calls).length;
    for (const key of ["other/repo#12", "#12a", "", "../x#12", "#"]) expect(await adapter.findTicket(key)).toBeNull();
    expect(apiCalls(calls)).toHaveLength(before);
    expect(await adapter.findTicket("#13")).toBeNull();
    expect(await adapter.findTicket("#14")).toBeNull();
  });

  test("github listPlanning lists open milestones and labels", async () => {
    const { pkcs8Pem } = await makeKey();
    const { calls, impl } = makeFetch((c) => {
      if (c.url.pathname === "/repos/acme/widgets/milestones") return [{ number: 3, title: "v1.2" }];
      if (c.url.pathname === "/repos/acme/widgets/labels") return [{ name: "bug" }, { name: "phil" }];
      return undefined;
    });
    const planning = await githubAdapter(fakeEnv(pkcs8Pem), "acme/widgets", impl).listPlanning();
    expect(planning).toEqual({ projects: [], cycles: [], milestones: [{ id: "3", name: "v1.2" }], labels: ["bug", "phil"] });
    expect(calls.find((c) => c.url.pathname === "/repos/acme/widgets/milestones")!.url.searchParams.get("state")).toBe("open");
  });

  test("a ticket's author is the issue's user login, or unknown without one", async () => {
    const { pkcs8Pem } = await makeKey();
    const { impl } = makeFetch((c) =>
      c.url.pathname === "/repos/acme/widgets/issues" ? [issueJson(1), issueJson(2, { user: null }), issueJson(3, { user: undefined })] : undefined,
    );
    const tickets = await githubAdapter(fakeEnv(pkcs8Pem), "acme/widgets", impl).recentOpenTickets(20);
    expect(tickets.map((t) => t.author)).toEqual(["octo-reporter", "unknown", "unknown"]);
  });

  test("recentOpenTickets(20) lists open issues by update time and filters out PRs", async () => {
    const { pkcs8Pem } = await makeKey();
    const { calls, impl } = makeFetch((c) =>
      c.url.pathname === "/repos/acme/widgets/issues" ? [issueJson(1), issueJson(2, { pull_request: { url: "x" } }), issueJson(3)] : undefined,
    );
    const tickets = await githubAdapter(fakeEnv(pkcs8Pem), "acme/widgets", impl).recentOpenTickets(20);

    const list = calls.find((c) => c.url.pathname === "/repos/acme/widgets/issues")!;
    expect(list.url.search).toBe("?state=open&sort=updated&per_page=20");
    expect(tickets.map((t) => t.externalId)).toEqual(["1", "3"]);
  });

  test("getTicket returns the issue with its comments", async () => {
    const { pkcs8Pem } = await makeKey();
    const { impl } = makeFetch((c) => {
      if (c.url.pathname === "/repos/acme/widgets/issues/9") return issueJson(9, { state: "closed" });
      if (c.url.pathname === "/repos/acme/widgets/issues/9/comments") {
        return [{ id: 31, body: "first", created_at: "2026-12-01T00:00:00Z", user: { id: 2, type: "Bot" } }];
      }
      return undefined;
    });
    const ticket = await githubAdapter(fakeEnv(pkcs8Pem), "acme/widgets", impl).getTicket("9");
    expect(ticket.state).toBe("closed");
    // No author_association: not one of the ticket's people.
    expect(ticket.comments).toEqual([
      { id: "31", author: { id: "2", isBot: true }, body: "first", createdAt: "2026-12-01T00:00:00Z", trusted: false },
    ]);
  });

  test("a comment is trusted only when its author_association is OWNER, MEMBER or COLLABORATOR", async () => {
    const { pkcs8Pem } = await makeKey();
    const associations = ["OWNER", "MEMBER", "COLLABORATOR", "CONTRIBUTOR", "FIRST_TIME_CONTRIBUTOR", "FIRST_TIMER", "MANNEQUIN", "NONE"];
    const { impl } = makeFetch((c) => {
      if (c.url.pathname === "/repos/acme/widgets/issues/9") return issueJson(9);
      if (c.url.pathname === "/repos/acme/widgets/issues/9/comments") {
        return associations.map((author_association, i) => ({
          id: 40 + i,
          body: author_association,
          created_at: "2026-12-01T00:00:00Z",
          user: { id: 100 + i, type: "User" },
          author_association,
        }));
      }
      return undefined;
    });
    const ticket = await githubAdapter(fakeEnv(pkcs8Pem), "acme/widgets", impl).getTicket("9");
    expect(Object.fromEntries(ticket.comments.map((c) => [c.body, c.trusted]))).toEqual({
      OWNER: true,
      MEMBER: true,
      COLLABORATOR: true,
      CONTRIBUTOR: false,
      FIRST_TIME_CONTRIBUTOR: false,
      FIRST_TIMER: false,
      MANNEQUIN: false,
      NONE: false,
    });
  });

  test("createTicket posts the issue and returns it", async () => {
    const { pkcs8Pem } = await makeKey();
    const { calls, impl } = makeFetch((c) => (c.method === "POST" && c.url.pathname === "/repos/acme/widgets/issues" ? issueJson(10) : undefined));
    const ticket = await githubAdapter(fakeEnv(pkcs8Pem), "acme/widgets", impl).createTicket({ title: "T", body: "B", labels: ["phil"] });
    expect(apiCalls(calls)[0].body).toEqual({ title: "T", body: "B", labels: ["phil"] });
    expect(ticket.externalKey).toBe("acme/widgets#10");
  });

  test("addLabel and removeLabel call the labels endpoints", async () => {
    const { pkcs8Pem } = await makeKey();
    const { calls, impl } = makeFetch((c) => (c.url.pathname.includes("/labels") ? [] : undefined));
    const adapter = githubAdapter(fakeEnv(pkcs8Pem), "acme/widgets", impl);
    await adapter.addLabel("5", "phil");
    await adapter.removeLabel("5", "needs info");
    const [add, remove] = apiCalls(calls);
    expect(add.method).toBe("POST");
    expect(add.url.pathname).toBe("/repos/acme/widgets/issues/5/labels");
    expect(add.body).toEqual({ labels: ["phil"] });
    expect(remove.method).toBe("DELETE");
    expect(remove.url.pathname).toBe("/repos/acme/widgets/issues/5/labels/needs%20info");
  });

  test("removeLabel ignores a label that is already gone", async () => {
    const { pkcs8Pem } = await makeKey();
    const { impl } = makeFetch((c) => (c.method === "DELETE" ? new Response("{}", { status: 404 }) : undefined));
    await expect(githubAdapter(fakeEnv(pkcs8Pem), "acme/widgets", impl).removeLabel("5", "phil")).resolves.toBeUndefined();
  });

  describe("ticket changes", () => {
    // Issue 5 is in the repo; milestone 3 is open, 4 closed; labels "bug" and "Needs Info" exist.
    function changeFetch(issue: unknown = issueJson(5)) {
      return makeFetch((c) => {
        const path = c.url.pathname;
        if (c.method === "GET" && path === "/repos/acme/widgets/issues/5") return issue;
        if (c.method === "GET" && path === "/repos/acme/widgets/issues/5/comments") return [];
        if (c.method === "GET" && path === "/repos/acme/widgets/milestones/3") return { number: 3, title: "v1.2", state: "open" };
        if (c.method === "GET" && path === "/repos/acme/widgets/milestones/4") return { number: 4, title: "v1.1", state: "closed" };
        if (c.method === "GET" && path.startsWith("/repos/acme/widgets/milestones/")) return new Response("{}", { status: 404 });
        if (c.method === "GET" && path.startsWith("/repos/acme/widgets/labels/")) {
          const name = decodeURIComponent(path.slice("/repos/acme/widgets/labels/".length)).toLowerCase();
          // "bugs" answers with another label's name and "listy" with a list, as a confused endpoint would.
          if (name === "listy") return [{ name: "listy" }];
          const found = { bug: "bug", "needs info": "Needs Info", bugs: "bug", "area/ui": "area/ui" }[name];
          return found ? { name: found } : new Response("{}", { status: 404 });
        }
        if (c.method === "PATCH" && path === "/repos/acme/widgets/issues/5") return issueJson(5, { milestone: { number: 3, title: "v1.2" } });
        if (path.startsWith("/repos/acme/widgets/issues/5/labels")) return [];
        return undefined;
      });
    }
    const writes = (calls: Call[]) => apiCalls(calls).filter((c) => c.method !== "GET");

    test("github updateTicket sets milestone and labels; refuses priority", async () => {
      const { pkcs8Pem } = await makeKey();
      const { calls, impl } = changeFetch();
      const adapter = githubAdapter(fakeEnv(pkcs8Pem), "acme/widgets", impl);
      const ticket = await adapter.updateTicket("5", { milestoneId: "3", addLabels: ["BUG"], removeLabels: ["needs info"] });
      const [patch, add, remove] = writes(calls);
      expect(patch.method).toBe("PATCH");
      expect(patch.url.pathname).toBe("/repos/acme/widgets/issues/5");
      expect(patch.body).toEqual({ milestone: 3 });
      expect(add.method).toBe("POST");
      expect(add.url.pathname).toBe("/repos/acme/widgets/issues/5/labels");
      expect(add.body).toEqual({ labels: ["bug"] });
      expect(remove.method).toBe("DELETE");
      expect(remove.url.pathname).toBe("/repos/acme/widgets/issues/5/labels/Needs%20Info");
      expect(writes(calls)).toHaveLength(3);
      // The issue is checked against the repo before any write.
      const all = apiCalls(calls);
      expect(all.findIndex((c) => c.method === "GET" && c.url.pathname === "/repos/acme/widgets/issues/5")).toBeLessThan(all.indexOf(patch));
      expect(ticket.externalKey).toBe("acme/widgets#5");

      for (const changes of [{ priority: 1 }, { projectId: "p" }, { cycleId: "c" }, { dueDate: "2026-12-20" }, { cycleId: null }] as const) {
        await expect(adapter.updateTicket("5", changes)).rejects.toThrow(UnsupportedError);
        await expect(adapter.validateChanges("5", changes)).rejects.toThrow(`${Object.keys(changes)[0]} isn't available on GitHub`);
      }
      expect(writes(calls)).toHaveLength(3);
    });

    test("github null clears the milestone, and validateChanges makes no writes", async () => {
      const { pkcs8Pem } = await makeKey();
      const { calls, impl } = changeFetch();
      const adapter = githubAdapter(fakeEnv(pkcs8Pem), "acme/widgets", impl);
      await adapter.validateChanges("5", { milestoneId: "3", addLabels: ["bug"] });
      expect(writes(calls)).toHaveLength(0);
      await adapter.updateTicket("5", { milestoneId: null });
      expect(writes(calls).map((c) => [c.method, c.body])).toEqual([["PATCH", { milestone: null }]]);
    });

    test("github refuses a milestone that isn't an open one of the repo", async () => {
      const { pkcs8Pem } = await makeKey();
      const { calls, impl } = changeFetch();
      const adapter = githubAdapter(fakeEnv(pkcs8Pem), "acme/widgets", impl);
      for (const milestoneId of ["4", "99", "3&state=closed", "../3", ""]) {
        await expect(adapter.updateTicket("5", { milestoneId })).rejects.toThrow(new ChangeRefusedError("That milestone isn't in this repo."));
      }
      expect(writes(calls)).toHaveLength(0);
      for (const c of apiCalls(calls)) expect(c.url.pathname).not.toContain("..");
    });

    test("github refuses the phil label and unknown labels, and never creates one", async () => {
      const { pkcs8Pem } = await makeKey();
      const { calls, impl } = changeFetch();
      const adapter = githubAdapter(fakeEnv(pkcs8Pem), "acme/widgets", impl);
      for (const changes of [{ addLabels: ["Phil"] }, { removeLabels: ["phil"] }]) {
        await expect(adapter.updateTicket("5", changes)).rejects.toThrow(new ChangeRefusedError("The phil label is changed by picking up, not directly."));
      }
      await expect(adapter.updateTicket("5", { addLabels: ["bug", "nope"] })).rejects.toThrow(new ChangeRefusedError("There's no label named nope."));
      expect(writes(calls)).toHaveLength(0);
    });

    test("github refuses path-like label names before any request", async () => {
      const { pkcs8Pem } = await makeKey();
      const { calls, impl } = changeFetch();
      const adapter = githubAdapter(fakeEnv(pkcs8Pem), "acme/widgets", impl);
      for (const [name, shown] of [["..", ".."], [".", "."], [" ", ""], [" .. ", ".."]]) {
        for (const changes of [{ addLabels: [name] }, { removeLabels: [name] }, { milestoneId: "3", addLabels: ["bug", name] }]) {
          await expect(adapter.updateTicket("5", changes)).rejects.toThrow(new ChangeRefusedError(`There's no label named ${shown}.`));
        }
      }
      expect(apiCalls(calls)).toHaveLength(0);
    });

    test("github looks up a label name with a slash with the slash encoded, and keeps the name check", async () => {
      const { pkcs8Pem } = await makeKey();
      const { calls, impl } = changeFetch();
      const adapter = githubAdapter(fakeEnv(pkcs8Pem), "acme/widgets", impl);
      await adapter.validateChanges("5", { addLabels: ["area/ui"] });
      // The slash stays inside the one path step, so the lookup can't reach a deeper endpoint.
      expect(apiCalls(calls).map((c) => c.url.pathname)).toContain("/repos/acme/widgets/labels/area%2Fui");
      await expect(adapter.validateChanges("5", { addLabels: ["a/b"] })).rejects.toThrow(new ChangeRefusedError("There's no label named a/b."));
      expect(writes(calls)).toHaveLength(0);
    });

    test("github refuses a label lookup that answers with another name or a list", async () => {
      const { pkcs8Pem } = await makeKey();
      const { calls, impl } = changeFetch();
      const adapter = githubAdapter(fakeEnv(pkcs8Pem), "acme/widgets", impl);
      await expect(adapter.updateTicket("5", { milestoneId: "3", addLabels: ["bugs"] })).rejects.toThrow(new ChangeRefusedError("There's no label named bugs."));
      await expect(adapter.updateTicket("5", { removeLabels: ["listy"] })).rejects.toThrow(new ChangeRefusedError("There's no label named listy."));
      expect(writes(calls)).toHaveLength(0);
    });

    test("github refuses an issue outside the repo, a pull request or a missing issue", async () => {
      const { pkcs8Pem } = await makeKey();
      for (const issue of [
        issueJson(5, { repository_url: "https://api.github.com/repos/other/repo" }),
        issueJson(5, { pull_request: {} }),
        new Response("{}", { status: 404 }),
      ]) {
        const { calls, impl } = changeFetch(issue);
        await expect(githubAdapter(fakeEnv(pkcs8Pem), "acme/widgets", impl).updateTicket("5", { addLabels: ["bug"] })).rejects.toThrow(
          new ChangeRefusedError("That ticket isn't in this project."),
        );
        expect(writes(calls)).toHaveLength(0);
      }
    });
  });

  test("a failed API call throws with the status", async () => {
    const { pkcs8Pem } = await makeKey();
    const { impl } = makeFetch((c) => (c.url.pathname.endsWith("/comments") ? new Response("nope", { status: 403 }) : undefined));
    await expect(githubAdapter(fakeEnv(pkcs8Pem), "acme/widgets", impl).postComment("5", "x")).rejects.toThrow(/403/);
  });
});

describe("githubAdapter statuses and sync comments", () => {
  beforeEach(() => clearInstallationTokenCache());
  const adapterWith = async (handler: (c: Call) => unknown | undefined) => {
    const { pkcs8Pem } = await makeKey();
    const fetched = makeFetch(handler);
    return { ...fetched, adapter: githubAdapter(fakeEnv(pkcs8Pem), "acme/widgets", fetched.impl) };
  };

  test("listStatuses is open and closed; getStatus reads the issue's state", async () => {
    const { adapter } = await adapterWith((c) => {
      if (c.url.pathname === "/repos/acme/widgets/issues/5") return issueJson(5, { state: "closed" });
      if (c.url.pathname === "/repos/acme/widgets/issues/6") return issueJson(6);
      return undefined;
    });
    expect(await adapter.listStatuses()).toEqual([
      { id: "open", name: "Open", type: "unstarted" },
      { id: "closed", name: "Closed", type: "completed" },
    ]);
    expect(await adapter.getStatus("5")).toEqual({ id: "closed", name: "Closed", type: "completed" });
    expect(await adapter.getStatus("6")).toEqual({ id: "open", name: "Open", type: "unstarted" });
  });

  test("getStatus on a missing issue is a 404 TicketApiError that is not retryable", async () => {
    const { adapter } = await adapterWith((c) => (c.url.pathname === "/repos/acme/widgets/issues/5" ? new Response("{}", { status: 404 }) : undefined));
    const error = await adapter.getStatus("5").catch((e: unknown) => e);
    expect(error).toBeInstanceOf(TicketApiError);
    expect(error).toMatchObject({ status: 404, retryable: false });
    expect((error as Error).message).toBe("GitHub get status failed: 404");
  });

  test("setStatus closed PATCHes state closed with state_reason completed", async () => {
    const { adapter, calls } = await adapterWith((c) => (c.method === "PATCH" ? issueJson(5, { state: "closed" }) : undefined));
    await adapter.setStatus("5", "closed");
    const patch = apiCalls(calls).find((c) => c.method === "PATCH")!;
    expect(patch.url.pathname).toBe("/repos/acme/widgets/issues/5");
    expect(patch.body).toEqual({ state: "closed", state_reason: "completed" });
  });

  test("setStatus open PATCHes state open only, and any other id is refused without a call", async () => {
    const { adapter, calls } = await adapterWith((c) => (c.method === "PATCH" ? issueJson(5) : undefined));
    await adapter.setStatus("5", "open");
    expect(apiCalls(calls).find((c) => c.method === "PATCH")!.body).toEqual({ state: "open" });
    const before = calls.length;
    await expect(adapter.setStatus("5", "In Progress")).rejects.toBeInstanceOf(ChangeRefusedError);
    expect(calls).toHaveLength(before);
  });

  test("postComment with a key appends the hidden marker; hasComment finds it among Phil's own comments since the time", async () => {
    const since = Date.UTC(2026, 11, 4, 10, 0, 0);
    const { adapter, calls } = await adapterWith((c) => {
      if (c.method === "POST" && c.url.pathname === "/repos/acme/widgets/issues/5/comments") return { id: 777 };
      if (c.method === "GET" && c.url.pathname === "/repos/acme/widgets/issues/5/comments") {
        return [
          { id: 1, body: "unrelated", user: { login: "someone", type: "User" } },
          // Anyone can paste Phil's marker; only Phil's own comment counts.
          { id: 3, body: "<!-- phil-sync:item-1:merged -->", user: { login: "mallory", type: "User" } },
          { id: 4, body: "<!-- phil-sync:item-1:merged -->", user: { login: "other-app[bot]", type: "Bot" } },
          { id: 2, body: "Started building.\n\n<!-- phil-sync:item-1:started -->", user: { login: `${SLUG}[bot]`, type: "Bot" } },
        ];
      }
      return undefined;
    });
    expect(await adapter.postComment("5", "Started building.", { key: "item-1:started" })).toEqual({ id: "777" });
    const post = apiCalls(calls).find((c) => c.method === "POST")!;
    expect(post.body).toEqual({ body: "Started building.\n\n<!-- phil-sync:item-1:started -->" });

    await adapter.postComment("5", "plain");
    expect(apiCalls(calls).filter((c) => c.method === "POST").at(-1)!.body).toEqual({ body: "plain" });

    expect(await adapter.hasComment("5", "item-1:started", since)).toEqual({ id: "2" });
    const list = apiCalls(calls).find((c) => c.method === "GET" && c.url.pathname.endsWith("/comments"))!;
    expect(list.url.searchParams.get("since")).toBe("2026-12-04T10:00:00.000Z");
    expect(list.url.searchParams.get("per_page")).toBe("100");
    expect(await adapter.hasComment("5", "item-1:merged", since)).toBeNull();
    // A key that is a prefix of another is not a match.
    expect(await adapter.hasComment("5", "item-1:start", since)).toBeNull();
  });

  test("an app that isn't installed is not retryable", async () => {
    const { adapter } = await adapterWith((c) => (c.url.pathname.endsWith("/installation") ? new Response("{}", { status: 404 }) : undefined));
    const error = await adapter.getStatus("5").catch((e: unknown) => e);
    expect(error).toMatchObject({ name: "NotInstalledError", status: 404, retryable: false });
    expect(isRetryable(error)).toBe(false);
  });

  test("403 with retry-after is retryable; 403 without rate-limit headers and 404 and 422 are not; 502 is", async () => {
    const failWith = async (response: Response) => {
      const { adapter } = await adapterWith((c) => (c.url.pathname.endsWith("/issues/5") ? response : undefined));
      return adapter.getStatus("5").catch((e: unknown) => e);
    };
    const retryAfter = await failWith(new Response("slow down", { status: 403, headers: { "retry-after": "30" } }));
    expect(retryAfter).toBeInstanceOf(TicketApiError);
    expect(retryAfter).toMatchObject({ status: 403, retryable: true });
    expect(isRetryable(await failWith(new Response("", { status: 403, headers: { "x-ratelimit-remaining": "0" } })))).toBe(true);
    expect(isRetryable(await failWith(new Response("", { status: 403, headers: { "x-ratelimit-remaining": "42" } })))).toBe(false);
    expect(isRetryable(await failWith(new Response("", { status: 403 })))).toBe(false);
    expect(isRetryable(await failWith(new Response("", { status: 404 })))).toBe(false);
    expect(isRetryable(await failWith(new Response("", { status: 422 })))).toBe(false);
    expect(isRetryable(await failWith(new Response("", { status: 502 })))).toBe(true);
    expect(isRetryable(await failWith(new Response("", { status: 429 })))).toBe(true);
    expect(isRetryable(await failWith(new Response("", { status: 408 })))).toBe(true);
    // The existing message is unchanged.
    expect(((await failWith(new Response("", { status: 502 }))) as Error).message).toBe("GitHub get status failed: 502");
  });
});

function b64urlToBytes(s: string): Uint8Array {
  const bin = atob(s.replace(/-/g, "+").replace(/_/g, "/"));
  return Uint8Array.from(bin, (ch) => ch.charCodeAt(0));
}

async function expectValidJwt(authorization: string, publicKey: CryptoKey) {
  expect(authorization.startsWith("Bearer ")).toBe(true);
  const [h, p, s] = authorization.slice(7).split(".");
  expect(JSON.parse(new TextDecoder().decode(b64urlToBytes(h)))).toEqual({ alg: "RS256", typ: "JWT" });
  const claims = JSON.parse(new TextDecoder().decode(b64urlToBytes(p)));
  expect(claims.iss).toBe("12345");
  expect(claims.exp - claims.iat).toBeLessThanOrEqual(600 + 60);
  const ok = await crypto.subtle.verify("RSASSA-PKCS1-v1_5", publicKey, b64urlToBytes(s), new TextEncoder().encode(`${h}.${p}`));
  expect(ok).toBe(true);
}
