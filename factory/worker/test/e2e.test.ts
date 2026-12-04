// End-to-end triage: recorded webhooks go in through SELF.fetch and run the real path (signature
// check, routing, the ProjectAgent, the triage graph, the judge, the ticket adapters). Only outbound
// HTTP is mocked: AI Gateway, the GitHub API and the Linear API. Any other URL fails the test. The one
// thing injected into the agent is its clock, so the coalescing wait can pass without waiting.
import { SELF, adminSecretsStore, applyD1Migrations, runDurableObjectAlarm, runInDurableObject, type D1Migration } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { afterEach, beforeAll, beforeEach, describe, expect, test, vi } from "vitest";
import { statusComment } from "../src/comments";
import { type Item, type Project, createProject, getItem, listItems, listModelCalls, setItem, upsertItem } from "../src/db/repo";
import { d1Sql } from "../src/db/sql";
import { COALESCE_MS, type ProjectAgent } from "../src/project-agent";
import { clearInstallationTokenCache } from "../src/tickets/github";
import { clearLinearActorCache, clearLinearTokenCache } from "../src/tickets/linear";
import issuesLabeled from "./fixtures/github/issues_labeled.json";
import issueCommentPlain from "./fixtures/github/issue_comment_plain.json";
import commentMention from "./fixtures/linear/comment_mention.json";
import { type SeenRequest, mockFetch } from "./support/access";
import { fakeLedger } from "./support/fake-ledger";
import { idleRunAgents } from "./support/idle-run-agent";

// Test-only secrets and key, generated here; the Worker reads them through its Secrets Store bindings.
const GITHUB_SECRET = `gh-${crypto.randomUUID()}`;
const LINEAR_SECRET = `lin-${crypto.randomUUID()}`;
const LINEAR_TOKEN = `tok-${crypto.randomUUID()}`;
const GATEWAY = `https://gateway.ai.cloudflare.com/v1/${env.ACCOUNT_ID}/${env.AI_GATEWAY_ID}/openrouter/v1/chat/completions`;
const GH = "https://api.github.com";

const db = d1Sql(env.DB);

function pemWrap(label: string, der: ArrayBuffer): string {
  const b64 = btoa(String.fromCharCode(...new Uint8Array(der)));
  return `-----BEGIN ${label}-----\n${b64.match(/.{1,64}/g)!.join("\n")}\n-----END ${label}-----\n`;
}

beforeAll(async () => {
  const { TEST_MIGRATIONS } = env as unknown as { TEST_MIGRATIONS: D1Migration[] };
  await applyD1Migrations(env.DB, TEST_MIGRATIONS);
  const pair = (await crypto.subtle.generateKey(
    { name: "RSASSA-PKCS1-v1_5", modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: "SHA-256" },
    true,
    ["sign", "verify"],
  )) as CryptoKeyPair;
  const appKey = pemWrap("PRIVATE KEY", (await crypto.subtle.exportKey("pkcs8", pair.privateKey)) as ArrayBuffer);
  for (const [binding, value] of [
    [env.GITHUB_WEBHOOK_SECRET, GITHUB_SECRET],
    [env.GITHUB_APP_PRIVATE_KEY, appKey],
    [env.LINEAR_WEBHOOK_SECRET, LINEAR_SECRET],
    [env.LINEAR_CLIENT_SECRET, `client-${crypto.randomUUID()}`],
    [env.OPENROUTER_KEY, `or-${crypto.randomUUID()}`],
    [env.AI_GATEWAY_TOKEN, `aig-${crypto.randomUUID()}`],
  ] as const) {
    using admin = adminSecretsStore(binding);
    await admin.create(value);
  }
});

beforeEach(() => {
  clearInstallationTokenCache();
  clearLinearTokenCache();
  clearLinearActorCache();
});

afterEach(() => {
  vi.restoreAllMocks();
});

// ---------- inbound: signed webhooks ----------

const hex = (buf: ArrayBuffer) => [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join("");

async function hmac(body: string, secret: string): Promise<string> {
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return hex(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(body)));
}

async function githubWebhook(event: string, payload: unknown): Promise<Response> {
  const body = JSON.stringify(payload);
  return SELF.fetch("https://factory.test/webhooks/github", {
    method: "POST",
    headers: { "X-GitHub-Event": event, "X-GitHub-Delivery": crypto.randomUUID(), "X-Hub-Signature-256": `sha256=${await hmac(body, GITHUB_SECRET)}` },
    body,
  });
}

async function linearWebhook(payload: Record<string, unknown>): Promise<Response> {
  const body = JSON.stringify({ ...payload, webhookTimestamp: Date.now() });
  return SELF.fetch("https://factory.test/webhooks/linear", {
    method: "POST",
    headers: { "Linear-Signature": await hmac(body, LINEAR_SECRET), "Linear-Delivery": crypto.randomUUID() },
    body,
  });
}

async function eventually<T>(read: () => Promise<T>, done: (value: T) => boolean): Promise<T> {
  for (let i = 0; i < 300; i++) {
    const value = await read();
    if (done(value)) return value;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error("timed out waiting");
}

async function seedProject(input: Pick<Project, "sourceKind" | "sourceRef">): Promise<Project> {
  return createProject(db, {
    name: "End to end",
    ...input,
    repo: "acme/shop",
    status: "active",
    specMd: "A tea shop's online store.",
    contextMd: "",
    policyMd: "",
    settings: {},
  });
}

// ---------- outbound: AI Gateway ----------

type ToolReply = Record<string, unknown>;

/**
 * AI Gateway's OpenRouter route. Each request must ask for a JSON-schema reply (withStructuredOutput,
 * method jsonSchema) with no forced tool call, and must make OpenRouter route only to providers that
 * honour it (provider.require_parameters). It is answered with an OpenAI-format chat completion whose
 * content is the JSON reply, chosen by `answer` from the schema name and the request's messages.
 */
function gatewayRoute(answer: (tool: string, userText: string) => ToolReply) {
  const calls: string[] = [];
  const route = async (request: Request) => {
    const body = (await request.json()) as {
      model: string;
      tools?: unknown[];
      tool_choice?: unknown;
      response_format?: { type?: string; json_schema?: { name?: string } };
      provider?: { require_parameters?: boolean };
      messages: { role: string; content: unknown }[];
    };
    if (body.tools !== undefined || body.tool_choice !== undefined) throw new Error("model request forces a tool");
    if (body.provider?.require_parameters !== true) throw new Error("model request without provider.require_parameters");
    const tool = body.response_format?.type === "json_schema" ? body.response_format.json_schema?.name : undefined;
    if (!tool) throw new Error("model request without a JSON-schema response format");
    calls.push(tool);
    const user = body.messages.filter((m) => m.role === "user").map((m) => (typeof m.content === "string" ? m.content : JSON.stringify(m.content)));
    return Response.json({
      id: `chatcmpl-${calls.length}`,
      object: "chat.completion",
      created: 1,
      model: body.model,
      choices: [
        {
          index: 0,
          message: { role: "assistant", content: JSON.stringify(answer(tool, user.join("\n"))) },
          finish_reason: "stop",
        },
      ],
      usage: { prompt_tokens: 1200, completion_tokens: 80, total_tokens: 1280, cost: 0.0021 },
    });
  };
  return { calls, route };
}

const posts = (seen: SeenRequest[], url: string) =>
  seen.filter((r) => r.method === "POST" && r.url === url).map((r) => JSON.parse(r.body) as Record<string, unknown>);

describe("end to end", () => {
  test("GitHub: label phil on a vague issue posts questions; a human reply after 2 minutes makes it ready", async () => {
    const repo = `acme/e2e-${crypto.randomUUID().slice(0, 8)}`;
    const project = await seedProject({ sourceKind: "github", sourceRef: repo });
    const reply = "Only the empty-string case: show 'Enter a value' under the field instead of crashing.";

    // GitHub: the app's installation and token, the issue, its comments, and comment posts.
    const comments: { id: number; body: string; created_at: string; user: { id: number; type: string }; author_association: string }[] = [];
    let nextId = 7001;
    const issue = {
      number: 42,
      title: "Crash on empty input",
      body: "It crashes.",
      html_url: `https://github.com/${repo}/issues/42`,
      repository_url: `${GH}/repos/${repo}`,
      state: "open",
      labels: [{ name: "phil" }],
      user: { login: "octo-reporter", id: 1001, type: "User" },
    };
    const gateway = gatewayRoute((tool, userText) => {
      if (tool === "triage") return { path: "full", reasons: ["changes input validation"] };
      if (tool === "readiness") {
        return userText.includes(reply)
          ? { ready: true, questions: [], missing: [], summary: "Show 'Enter a value' instead of crashing on empty input." }
          : { ready: false, questions: ["Which input crashes?", "What should happen instead?"], missing: ["the failing input", "expected behaviour"] };
      }
      throw new Error(`unexpected tool ${tool}`);
    });
    const { seen } = mockFetch({
      [GATEWAY]: gateway.route,
      [`${GH}/repos/${repo}/installation`]: () => Response.json({ id: 77 }),
      [`${GH}/app/installations/77/access_tokens`]: () =>
        Response.json({ token: "ghs_fake", expires_at: new Date(Date.now() + 3600_000).toISOString() }, { status: 201 }),
      [`${GH}/repos/${repo}/issues/42`]: () => Response.json(issue),
      [`${GH}/repos/${repo}/issues/42/comments`]: async (request) => {
        if (request.method === "GET") return Response.json(comments);
        const { body } = (await request.json()) as { body: string };
        // Phil's comments come back on later reads, authored by the app's bot user.
        comments.push({ id: nextId, body, created_at: new Date().toISOString(), user: { id: 5000, type: "Bot" }, author_association: "NONE" });
        return Response.json({ id: nextId++ }, { status: 201 });
      },
    });

    // The agent's clock, so the coalescing wait can pass.
    const stub = env.PROJECT_AGENT.getByName(project.id);
    const clock = { t: Date.now() };
    const runs = idleRunAgents();
    await runInDurableObject(stub, (agent: ProjectAgent) => {
      agent.hooks = { now: () => clock.t, runAgent: runs.stub, ledger: fakeLedger().ledger };
    });
    const item = async () => (await listItems(db, project.id))[0] as Item | undefined;
    const runAlarmAfterWait = async () => {
      clock.t += COALESCE_MS + 1;
      expect(await runDurableObjectAlarm(stub)).toBe(true);
    };

    // 1. A maintainer labels the issue `phil`.
    const labeled = { ...issuesLabeled, repository: { full_name: repo }, issue: { ...issuesLabeled.issue, html_url: issue.html_url } };
    expect((await githubWebhook("issues", labeled)).status).toBe(202);
    await eventually(item, (found) => found?.pendingSince != null);

    // 2. Two minutes later the alarm runs triage: the ticket is vague, so Phil asks.
    await runAlarmAfterWait();
    expect(await item()).toMatchObject({ state: "waiting", openQuestions: ["Which input crashes?", "What should happen instead?"], pendingSince: null });

    // 3. A collaborator answers on the issue.
    const humanReply = {
      ...issueCommentPlain,
      repository: { full_name: repo },
      issue: { ...issueCommentPlain.issue, html_url: issue.html_url },
      comment: { ...issueCommentPlain.comment, id: 900010, body: reply, user: { login: "octo-maintainer", id: 1002, type: "User" }, author_association: "COLLABORATOR" },
      sender: { login: "octo-maintainer", id: 1002, type: "User" },
    };
    comments.push({ id: 900010, body: reply, created_at: new Date().toISOString(), user: { id: 1002, type: "User" }, author_association: "COLLABORATOR" });
    expect((await githubWebhook("issue_comment", humanReply)).status).toBe(202);
    await eventually(item, (found) => found?.pendingSince != null);

    // 4. Two minutes after the reply, the recheck finds it ready and Phil queues it.
    await runAlarmAfterWait();

    const posted = posts(seen, `${GH}/repos/${repo}/issues/42/comments`).map((p) => p.body as string);
    expect(posted).toHaveLength(2);
    expect(posted[0]).toBe("I can't start this yet. I need:\n\n1. Which input crashes?\n2. What should happen instead?");
    expect(posted[1]).toBe("Queued (full path): Show 'Enter a value' instead of crashing on empty input.");

    // Ready, and with the project's build slot free, its build starts.
    const final = await item();
    expect(final).toMatchObject({ state: "building", path: "full", openQuestions: [], pendingSince: null });
    expect(runs.started).toHaveLength(1);
    const calls = await listModelCalls(db, final!.id);
    expect(calls.map((c) => c.step)).toEqual(["triage", "readiness", "triage", "readiness"]);
    expect(calls.every((c) => c.costUsd === 0.0021 && c.inputTokens === 1200 && c.outputTokens === 80)).toBe(true);
    expect(gateway.calls).toEqual(["triage", "readiness", "triage", "readiness"]);
  });

  test("Linear: @phil status on a waiting issue replies with status", async () => {
    const team = crypto.randomUUID();
    const issueId = commentMention.data.issueId;
    const project = await seedProject({ sourceKind: "linear", sourceRef: team });
    const { item: seeded } = await upsertItem(db, project.id, {
      kind: "linear",
      externalId: issueId,
      externalKey: "ENG-123",
      externalUrl: "https://linear.app/acme/issue/ENG-123",
      title: "Crash on empty input",
    });
    await setItem(db, seeded.id, { state: "waiting", path: "quick", openQuestions: ["Which input crashes?"] });
    const waiting = (await getItem(db, seeded.id))!;

    const gateway = gatewayRoute((tool) => {
      if (tool === "classify_mention") return { intent: "status" };
      throw new Error(`unexpected tool ${tool}`);
    });
    const graphql: { query: string; variables: Record<string, unknown> }[] = [];
    const { seen } = mockFetch({
      [GATEWAY]: gateway.route,
      "https://api.linear.app/oauth/token": () => Response.json({ access_token: LINEAR_TOKEN, expires_in: 3600 }),
      "https://api.linear.app/graphql": async (request) => {
        const sent = (await request.json()) as { query: string; variables: Record<string, unknown> };
        graphql.push(sent);
        if (sent.query.includes("commentCreate")) return Response.json({ data: { commentCreate: { success: true, comment: { id: "phil-comment-1" } } } });
        // The mentioning actor's trust check: a workspace member who isn't a guest.
        if (sent.query.includes("user(id: $id)")) return Response.json({ data: { user: { id: sent.variables.id, guest: false, active: true, app: false } } });
        if (sent.query.includes("issue(id: $id)") && sent.variables.id === issueId) {
          // The routing lookup and the adapter's scope check both read the issue's team.
          return Response.json({
            data: { issue: { team: { id: team }, project: null, identifier: "ENG-123", url: "https://linear.app/acme/issue/ENG-123", title: "Crash on empty input" } },
          });
        }
        throw new Error(`unexpected Linear query: ${sent.query}`);
      },
    });

    // The documented minimal Comment shape (no team), from a workspace member who isn't Phil.
    const payload = { ...commentMention, data: { ...commentMention.data, body: "@phil status" } };
    expect(payload.actor.id).not.toBe(env.LINEAR_APP_USER_ID);
    expect(payload.data).not.toHaveProperty("issue");
    expect((await linearWebhook(payload)).status).toBe(202);

    await eventually(
      async () => graphql.filter((g) => g.query.includes("commentCreate")).length,
      (n) => n >= 1,
    );
    // Let the agent finish recording the reply.
    await eventually(
      () => db.first<{ n: number }>("SELECT COUNT(*) AS n FROM item_events WHERE item_id = ? AND kind = 'comment_posted'", [seeded.id]),
      (row) => (row?.n ?? 0) >= 1,
    );

    const creates = graphql.filter((g) => g.query.includes("commentCreate"));
    expect(creates).toHaveLength(1);
    expect(creates[0].variables).toEqual({ input: { issueId, body: statusComment(waiting) } });
    expect(statusComment(waiting)).toBe("I'm waiting on answers before I can start. I still need:\n\n1. Which input crashes?");
    // The member's trust was checked once, by user ID as a GraphQL variable.
    const userLookups = graphql.filter((g) => g.query.includes("user(id: $id)"));
    expect(userLookups.map((g) => g.variables)).toEqual([{ id: payload.actor.id }]);
    // Every Linear call carried the app-actor token.
    for (const r of seen.filter((s) => s.url === "https://api.linear.app/graphql")) {
      expect(r.headers.get("Authorization")).toBe(`Bearer ${LINEAR_TOKEN}`);
    }

    // Only the mention was classified: no triage or readiness, and the item didn't move.
    expect(gateway.calls).toEqual(["classify_mention"]);
    expect((await listModelCalls(db, seeded.id)).map((c) => c.step)).toEqual(["classify_mention"]);
    expect(await getItem(db, seeded.id)).toMatchObject({ state: "waiting", pendingSince: null });
  });
});
